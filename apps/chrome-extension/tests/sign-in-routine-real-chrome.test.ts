// Site sign-in routines (E59.1, #1292), replayed in real, headful Chrome. Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/sign-in-routine-real-chrome.test.ts
//
// The routine is learned from the owner's run steps (the Knowledge Graph package's fixtures for att.com and marriott.com, modelled on their run
// exports) by the package's own `learnSignInRoutine`, and replayed by its own `replaySignInRoutine` against an AT&T-like and a Marriott-like
// page. The ports are bound as the console binds them: the element is found by the browser toolset's own page script (`routineFindScript`,
// imported unchanged), and every action is the extension's own `click` and `type` (handleRequest in src/remote.ts: the real, trusted mouse
// and keys over the DevTools protocol). A saved login's typing is the fabric's; here the test types invented values the same way, after the
// steps `sign_in_with_saved_login` takes first (tick "keep me signed in", confirm its "Heads up" dialog, never submit under a dialog).
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';
import { learnSignInRoutine, replaySignInRoutine, type RecordedStep, type RoutineAction, type RoutinePorts, type SignInRoutine } from '../../../console/packages/hexactra-kgraph/src/sign-in/routine';
import { firstSingle, noneShown, routineFindScript } from '../../../console/packages/hexactra-browser-agent/src/routine-script';
import { COVER_SELECTOR, signInCoverScript, STAY_CONFIRM_SELECTOR, STAY_SELECTOR, stayConfirmScript, stayScript } from '../../../console/packages/hexactra-browser-agent/src/stay-script';

const CHROME = process.env.HEXACTRA_REAL_CHROME;
const FIXTURES = join(__dirname, '../../../console/packages/hexactra-kgraph/test/fixtures/sign-in');
const USER = 'owner@example.test';
const PASSWORD = 'invented-pw-5512';
const CODE = '730914';

/**
 * AT&T-like: the user ID page, then the password page with a styled "Keep me signed in" box whose tick opens an Angular-style "Heads up"
 * dialog over the page; Sign in under the open dialog spins forever, as AT&T's did. With __CHECK__ the site shows a security check instead of
 * the password page.
 */
const ATT = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; margin: 40px; } [hidden] { display: none !important; }
  .keep input { position: absolute; opacity: 0; width: 1px; height: 1px; } .keep span { display: inline-block; padding: 8px; border: 1px solid #333; }
  .fixed { position: fixed; inset: 0; z-index: 1050; background: rgba(0,0,0,.5); } .modal-dialog { background: #fff; width: 380px; margin: 120px auto; padding: 24px; }
  .spinner { width: 40px; height: 40px; border: 4px solid #09c; border-radius: 50%; }
</style></head><body>
<form id="u"><label>User ID <input id="userID" type="email" autocomplete="username"></label> <button id="continue" type="submit">Continue</button></form>
<form id="p" hidden><input id="password" type="password">
<label class="keep" for="keepMeIn"><input id="keepMeIn" type="checkbox"><span>Keep me signed in</span></label>
<button id="signin" type="submit">Sign in</button></form>
<div id="check" hidden><h2>Security check</h2><div id="captcha">Select every picture with a bus</div></div>
<div id="out"></div>
<ngb-modal-window id="heads" class="d-block fixed" role="dialog" aria-modal="true" aria-labelledby="ht" hidden><div class="modal-dialog"><h2 id="ht">Heads up</h2>
<p>This feature reduces the need to sign in again on this device. Don't use it on a shared device.</p>
<button id="cancel" type="button">Cancel</button> <button id="gotit" type="button">Got it</button></div></ngb-modal-window>
<script>
  window.__clicks = [];
  const keep = document.getElementById('keepMeIn'); const heads = document.getElementById('heads');
  keep.addEventListener('change', () => { if (keep.checked) setTimeout(() => heads.hidden = false, 200); });
  document.getElementById('cancel').addEventListener('click', (e) => { window.__clicks.push(['cancel', e.isTrusted]); keep.checked = false; heads.hidden = true; });
  document.getElementById('gotit').addEventListener('click', (e) => { window.__clicks.push(['gotit', e.isTrusted]); heads.hidden = true; });
  document.getElementById('u').addEventListener('submit', (e) => { e.preventDefault(); window.__user = document.getElementById('userID').value;
    setTimeout(() => { document.getElementById('u').hidden = true; document.getElementById(__CHECK__ ? 'check' : 'p').hidden = false; }, 300); });
  document.getElementById('p').addEventListener('submit', (e) => { e.preventDefault();
    const open = !heads.hidden; const ok = window.__user === '${USER}' && document.getElementById('password').value === '${PASSWORD}';
    if (open) { document.getElementById('out').innerHTML = '<div class="spinner"></div>'; return; }
    document.getElementById('p').hidden = true; document.getElementById('out').textContent = ok ? 'Signed in' + (keep.checked ? ' (kept)' : '') : 'Wrong password'; });
</script></body></html>`;

/**
 * Marriott-like: email and password with React ids that change on every load (":r<random>:-email"), Sign in; the verification method (email)
 * and "Send code"; the code field (another generated id), "Skip verification next time" and Verify.
 */
const MARRIOTT = `<!doctype html><html><head><meta charset="utf-8"><style>body { font-family: sans-serif; margin: 40px; } [hidden] { display: none !important; }</style></head><body>
<div id="app"></div><div id="out"></div>
<script>
  const r = () => ':r' + Math.random().toString(36).slice(2, 5) + ':';
  const a = r(), c = r();
  document.getElementById('app').innerHTML =
    '<form id="f"><input id="' + a + '-email" type="text" name="email"> <input id="' + a + '-password" type="password" name="password">' +
    ' <button type="button" data-testid="sign-in-btn-submit">Sign in</button></form>' +
    '<div id="m" hidden><label><input type="radio" id="email" name="m"> Email</label> <label><input type="radio" id="sms" name="m"> Text</label>' +
    ' <button type="button" data-testid="send-code-btn">Send code</button></div>' +
    '<div id="v" hidden><input id="' + c + '" autocomplete="one-time-code"> <label><input type="checkbox" id="skip-verification"> Skip next time</label>' +
    ' <button type="button" data-testid="verify-button">Verify</button></div>';
  const $ = (s) => document.querySelector(s);
  $('[data-testid="sign-in-btn-submit"]').addEventListener('click', () => {
    window.__ok = document.getElementById(a + '-email').value === '${USER}' && document.getElementById(a + '-password').value === '${PASSWORD}';
    $('#f').hidden = true; setTimeout(() => $('#m').hidden = false, 300); });
  $('[data-testid="send-code-btn"]').addEventListener('click', (e) => { window.__method = $('#email').checked ? 'email' : 'none'; window.__sent = e.isTrusted; $('#m').hidden = true; setTimeout(() => $('#v').hidden = false, 300); });
  $('[data-testid="verify-button"]').addEventListener('click', () => {
    const ok = window.__ok && document.getElementById(c).value === '${CODE}' && window.__method === 'email';
    $('#v').hidden = true; $('#out').textContent = ok ? 'Signed in' + ($('#skip-verification').checked ? ' (trusted)' : '') : 'Wrong'; });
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function evaluate<T>(expression: string): Promise<T> {
  const r = await page.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

async function load(html: string, ready: string) {
  await page.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(html).toString('base64')}` });
  for (let i = 0; i < 50; i += 1) {
    if ((await evaluate<string>('document.readyState')) === 'complete' && (await evaluate<boolean>(`!!document.querySelector(${JSON.stringify(ready)})`))) return;
    await sleep(100);
  }
  throw new Error('the fixture did not load');
}

let op = 0;
const request = (action: Record<string, unknown>): BridgeRequest => ({ type: 'request', id: `op-${++op}`, action: { ...action, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });
const click = (selector: string) => handleRequest(request({ type: 'click', selector }));
const type = (selector: string, text: string, submit: boolean) => handleRequest(request({ type: 'type', selector, text, clear: true, submit }));

const counts = (selectors: readonly string[]) => evaluate<{ counts: number[] }>(routineFindScript(selectors)).then((v) => v.counts);

/** The ports as the console binds them: the toolset's page script to find, the extension's own click and type to act. */
function ports(log: string[]): RoutinePorts {
  return {
    find: async (selectors, waitMs) => {
      for (let waited = 0; ; waited += 250) {
        const i = firstSingle(await counts(selectors));
        if (i >= 0) return selectors[i]!;
        if (waited >= waitMs) return null;
        await sleep(250);
      }
    },
    gone: async (selectors, waitMs) => {
      for (let waited = 0; ; waited += 250) {
        if (noneShown(await counts(selectors))) return true;
        if (waited >= waitMs) return false;
        await sleep(250);
      }
    },
    act: async (a: RoutineAction) => {
      log.push(a.kind === 'login' ? `login:${a.username ?? ''}:${a.password ?? ''}` : `${a.kind}:${a.selector}`);
      if (a.kind === 'click') return { ok: (await click(a.selector)).ok === true };
      if (a.kind === 'email_code' || a.kind === 'saved_code') return { ok: (await type(a.selector, CODE, a.submit)).ok === true };
      if (a.username) {
        const r = await type(a.username, USER, a.submit && !a.password);
        if (!r.ok) return { ok: false, text: 'the username was not typed' };
      }
      if (!a.password) return { ok: true };
      // What `sign_in_with_saved_login` does before the password: tick "keep me signed in", confirm its dialog, never submit under a dialog.
      if ((await evaluate<{ found?: boolean }>(stayScript())).found) {
        await click(STAY_SELECTOR);
        for (let i = 0; i < 8; i += 1) {
          if ((await evaluate<{ found: boolean }>(stayConfirmScript())).found) {
            await click(STAY_CONFIRM_SELECTOR);
            break;
          }
          await sleep(250);
        }
      }
      if (a.submit) {
        const cover = await evaluate<{ covered: boolean; act?: string | null; title?: string }>(signInCoverScript(a.password));
        if (cover.covered) {
          if (!cover.act) return { ok: false, text: `A dialog covers Sign in: ${cover.title ?? ''}` };
          await click(COVER_SELECTOR);
        }
      }
      const r = await type(a.password, PASSWORD, a.submit);
      return { ok: r.ok === true, text: r.ok ? '' : 'the password was not typed' };
    },
  };
}

function learned(file: string): SignInRoutine {
  const f = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as { site: string; login: string; steps: RecordedStep[] };
  const r = learnSignInRoutine(f);
  if (!r.ok) throw new Error(r.reason);
  // A real-browser test waits a little less than a site would.
  return { ...r.routine, waitMs: 8_000 };
}

describe.skipIf(!CHROME)('site sign-in routines, replayed in real headful Chrome (E59.1)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    profile = mkdtempSync(join(tmpdir(), 'hexactra-routine-'));
    // Headful: a real window on the display (AGENTS.md, "Never a headless browser").
    chrome = spawn(CHROME!, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1000,700', 'about:blank'], { stdio: 'ignore' });
    let port = '';
    for (let i = 0; i < 100 && !port; i += 1) {
      await sleep(100);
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
    const exited = chrome && chrome.exitCode === null ? new Promise((r) => chrome!.once('exit', r)) : Promise.resolve();
    chrome?.kill('SIGTERM');
    await Promise.race([exited, sleep(5_000)]);
    try {
      if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      // Left behind under the temporary directory.
    }
  });

  it('AT&T-like: the user ID, then the password; "Keep me signed in" ticked and its "Heads up" confirmed with a real click before Sign in', async () => {
    await load(ATT.replace(/__CHECK__/g, 'false'), '#userID');
    const log: string[] = [];
    const result = await replaySignInRoutine(learned('att.steps.json'), ports(log));
    expect(result).toEqual({ kind: 'signed_in', steps: 2 });
    expect(log).toEqual(['login:#userID:', 'login::#password']);
    expect(await evaluate<string>('document.getElementById("out").textContent')).toBe('Signed in (kept)');
    // "Got it" with the real mouse, never "Cancel".
    expect(await evaluate('window.__clicks')).toEqual([['gotit', true]]);
  }, 60_000);

  it('Marriott-like: ids generated on this load are found by their stable part; email method, the code, skip, verify', async () => {
    await load(MARRIOTT, '[data-testid="sign-in-btn-submit"]');
    // The ids on this load are not the ones the routine was learned on (#:r9:-email).
    expect(await evaluate<number>('document.querySelectorAll("#\\\\:r9\\\\:-email").length')).toBe(0);
    const log: string[] = [];
    const result = await replaySignInRoutine(learned('marriott.steps.json'), ports(log));
    expect(result).toEqual({ kind: 'signed_in', steps: 7 });
    expect(log).toEqual([
      'login:input[id$="-email"]:input[id$="-password"]',
      'click:button[data-testid="sign-in-btn-submit"]',
      'click:#email',
      'click:button[data-testid="send-code-btn"]',
      'email_code:input[autocomplete="one-time-code"]',
      'click:#skip-verification',
      'click:button[data-testid="verify-button"]',
    ]);
    expect(await evaluate<string>('document.getElementById("out").textContent')).toBe('Signed in (trusted)');
    expect(await evaluate<boolean>('window.__sent')).toBe(true);
  }, 60_000);

  it('a page that does not match: the routine stops at the step with the reason and types nothing more', async () => {
    await load(ATT.replace(/__CHECK__/g, 'true'), '#userID');
    const log: string[] = [];
    const result = await replaySignInRoutine(learned('att.steps.json'), ports(log));
    expect(result).toEqual({ kind: 'mismatch', step: 2, reason: 'the password field (#password) is not on the page' });
    expect(log).toEqual(['login:#userID:']);
    expect(await evaluate<boolean>('!document.getElementById("check").hidden')).toBe(true);
  }, 60_000);
});
