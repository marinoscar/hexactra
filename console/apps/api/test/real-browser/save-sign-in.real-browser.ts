// E58.24 (#1270): the owner's flow of run e3b31969, end to end, in real headful Chrome. The real API (createApp, a real database, the owner's
// default state: the built-in store by default, no saved login, console defaults) serves the built web app; a run asks for a sign-in on an
// https page; the owner opens the real Inbox question page `/inbox/q/:id` in Chrome, sees "Save this login" ticked, types the sign-in and
// presses Sign in with the real mouse; the agent types it; the login is in the built-in store for that exact origin, and a step says so.
//
// Never headless (AGENTS.md, "Never a headless browser"): Chrome opens a window on the display. In CI and containers: under `xvfb-run -a`.
//
//   xvfb-run -a npm run test:real-browser --workspace=api
//
// Only the fabric (the browser service) and the model are fakes, as in save-sign-in-default.db.spec.ts (test/support/sign-in-world.ts).
import '../support/secrets-store-env';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

process.env.HEXACTRA_TEST_SKIP_DOCS = '1';

import { createApp } from '../../src/main';
import { askedToSignIn, deploymentSwitch, login, MARRIOTT_ORIGIN, saveSteps, signInWorld, stopJobWorker, typedAndFinished, type SignInWorld } from '../support/sign-in-world';

const CHROME = process.env.HEXACTRA_REAL_CHROME || '/usr/bin/google-chrome';
const WEB_DIST = resolve(__dirname, '../../../web/dist');
/** Screenshots of the page as the owner saw it (CI uploads the folder when the job fails). */
const SHOTS = process.env.HEXACTRA_E2E_SHOTS || join(tmpdir(), 'hexactra-sign-in-e2e');
const stamp = `${Date.now()}`;
const PASSWORD = `CANARY-browser-${stamp}-e58-24`;
const USERNAME = `owner-browser-${stamp}@example.test`;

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

let app: NestFastifyApplication;
let w: SignInWorld;
let web: Server;
let webUrl = '';
let chrome: ChildProcess | null = null;
let profile = '';
let page: Cdp;

/**
 * A page of the web origin with none of the app's code, where the test signs the browser in (#1276). The app's own pages probe the session
 * on start (`POST /api/auth/refresh`), and the refresh cookie is rotated on every use. Signed in from an app page, that page's probe can
 * reach the server after the sign-in set the cookie and still be in flight when the test navigates away: the server rotates the cookie, the
 * aborted response never stores the new one, the question page presents the old one, reuse detection revokes the session and the page
 * shows the sign-in screen instead of the card. On this page nothing but the test touches the cookie.
 */
const SIGN_IN_PAGE = '/__e2e/sign-in';

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

/** The built web app, as the console's nginx serves it: its files, `index.html` for every app route, and `/api` passed to the API. */
function webServer(apiPort: number): Server {
  return createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === SIGN_IN_PAGE) {
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><title>sign-in</title>');
      return;
    }
    if (url.startsWith('/api/')) {
      const up = httpRequest({ host: '127.0.0.1', port: apiPort, path: url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on('error', () => res.writeHead(502).end());
      req.pipe(up);
      return;
    }
    const path = normalize(decodeURIComponent(url.split('?')[0]!)).replace(/^(\.\.[/\\])+/, '');
    let file = join(WEB_DIST, path);
    if (!file.startsWith(WEB_DIST) || !existsSync(file) || path === '/' || !extname(file)) file = join(WEB_DIST, 'index.html');
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  });
}

async function evaluate<T>(expression: string): Promise<T> {
  const r = await page.send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value as T;
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  await shot(`timeout-${what.replace(/\W+/g, '-')}`);
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
}

async function shot(name: string): Promise<void> {
  try {
    const r = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
  } catch {
    // A picture is a help for the reader, never the test.
  }
}

async function navigate(path: string): Promise<void> {
  await page.send('Page.navigate', { url: `${webUrl}${path}` });
  await until(`${path} to load`, () => evaluate<boolean>(`document.readyState === 'complete' && location.pathname === ${JSON.stringify(path.split('?')[0])}`));
}

/** A real, trusted click at the middle of the element (the mouse, as the owner's). */
async function click(selector: string): Promise<void> {
  const box = await until(`${selector} to be visible`, () =>
    evaluate<{ x: number; y: number } | null>(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`),
  );
  for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

/** Types into a field as a keyboard does: click it, make sure it has the focus, then insert the text (React sees real input events). */
async function typeInto(selector: string, text: string): Promise<void> {
  await click(selector);
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await page.send('Input.insertText', { text });
  await until(`${selector} to hold the text`, () => evaluate<boolean>(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`), 5_000);
}

beforeAll(async () => {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME} (set HEXACTRA_REAL_CHROME)`);
  if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
  if (!existsSync(join(WEB_DIST, 'index.html'))) throw new Error(`the web app is not built (${WEB_DIST}): npm run build`);
  rmSync(SHOTS, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });

  app = await createApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (app.getHttpServer().address() as { port: number }).port;
  await stopJobWorker(app);
  await deploymentSwitch(app, stamp, true);
  w = signInWorld(app);

  web = webServer(apiPort);
  await new Promise<void>((ok) => web.listen(0, '127.0.0.1', () => ok()));
  webUrl = `http://127.0.0.1:${(web.address() as { port: number }).port}`;

  profile = mkdtempSync(join(tmpdir(), 'hexactra-sign-in-e2e-'));
  // Headful: a real window on the display. No headless flag of any kind.
  chrome = spawn(CHROME, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--window-size=1280,1000', 'about:blank'], { stdio: 'ignore' });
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
  // A display with no window manager gives the window no focus: keep the page focused, as the owner's own window is.
  await page.send('Page.bringToFront');
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
});

afterAll(async () => {
  page?.close();
  chrome?.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  if (profile) rmSync(profile, { recursive: true, force: true });
  await new Promise<void>((ok) => (web ? web.close(() => ok()) : ok()));
  if (app) await deploymentSwitch(app, stamp, false).catch(() => undefined);
  await app?.close();
});

describe('the owner signs in on the Inbox question page in real Chrome, and the login is saved (E58.24)', () => {
  it('sees "Save this login" ticked, answers, and the login is in the built-in store for the exact origin, with a step', async () => {
    const email = `owner-e2e-${stamp}@example.test`;
    const o = await login(app, email);
    const { run, q } = await askedToSignIn(w, o.userId, 'browser');

    // Signed in as the owner, in the browser: the test sign-in sets the refresh cookie, and the app signs in from it. From a page that runs
    // no app code, so no probe of the app's can rotate the cookie behind the test's back (SIGN_IN_PAGE).
    await navigate(SIGN_IN_PAGE);
    const status = await evaluate<number>(
      `fetch('/api/auth/test/login', { method: 'POST', credentials: 'include', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: ${JSON.stringify(email)}, role: 'contributor' }) }).then((r) => r.status)`,
    );
    expect([0, 302]).toContain(status);

    await navigate(`/inbox/q/${q.id}`);
    // The card as the owner sees it: the sign-in fields and "Save this login", ticked; no "Not offered to save" line.
    await until('the sign-in card', () => evaluate<boolean>(`!!document.querySelector('input[autocomplete="current-password"]')`));
    const card = await until('the Save box', () =>
      evaluate<{ checked: boolean; label: string } | null>(
        `(() => { const box = document.querySelector('[data-testid="save-sign-in"] input[type="checkbox"]'); return box ? { checked: box.checked, label: document.querySelector('[data-testid="save-sign-in"]').innerText } : null; })()`,
      ),
    );
    await shot('1-question-page');
    expect(card.checked).toBe(true);
    expect(card.label).toContain('Save this login for www.marriott.com in your saved logins');
    expect(await evaluate<boolean>(`!!document.querySelector('[data-testid="save-sign-in-unavailable"]')`)).toBe(false);

    await typeInto('input[autocomplete="username"]', USERNAME);
    await typeInto('input[autocomplete="current-password"]', PASSWORD);
    await shot('2-filled');
    await click('[data-testid="question-actions"] button.MuiButton-contained');

    // The answer reached the server from the page, with the box as the owner left it.
    const answered = await until('the answer', async () => {
      const row = await w.prisma.question.findUnique({ where: { id: q.id }, select: { status: true, response: true } });
      return row?.status === 'answered' ? row : null;
    });
    await shot('3-answered');
    expect(answered.response).toMatchObject({ outcome: 'completed', value: USERNAME, saveRequested: true, channel: 'web' });
    expect(JSON.stringify(answered.response)).not.toContain(PASSWORD);

    // The agent types the sign-in; the run saves it to the owner's store as it is typed.
    expect(await typedAndFinished(w, run.id, o.userId, USERNAME)).toBe('succeeded');
    expect(await saveSteps(w, run.id)).toEqual([['save_sign_in', true, 'Saved the sign-in for www.marriott.com to the built-in store']]);
    expect(await w.storedLogins(o.userId)).toEqual([expect.objectContaining({ username: USERNAME, matchKind: 'exact', origins: expect.arrayContaining([MARRIOTT_ORIGIN]) })]);
  });
});
