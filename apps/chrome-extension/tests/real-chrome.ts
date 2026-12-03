// The one launcher and teardown the real-Chrome tests share (#1308). Never headless: Chrome gets a real window on the display
// (AGENTS.md, "Never a headless browser"), so the caller runs under `xvfb-run -a` and this refuses to start without a DISPLAY.
//
// Teardown waits for Chrome, and every process it started, to exit before the profile is removed: Chrome writes into its profile
// (`Default/`, the crash database) until it has exited, and removing the directory while it still writes fails with ENOTEMPTY. Chrome
// is started as the leader of its own process group, so the whole group is asked to stop, then killed if it does not. The removal
// still retries on ENOTEMPTY/EBUSY, and a profile that cannot be removed is reported and left to the OS: cleanup never fails a test.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface RealChrome {
  proc: ChildProcess;
  profile: string;
  /** The DevTools port. */
  port: string;
  /** The browser's DevTools WebSocket URL. */
  browserWs: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts headful Chrome with a fresh profile under the temporary directory, and waits for its DevTools port. */
export async function startChrome(binary: string, prefix: string, windowSize = '1000,700'): Promise<RealChrome> {
  if (!existsSync(binary)) throw new Error(`HEXACTRA_REAL_CHROME=${binary} does not exist`);
  if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
  const profile = mkdtempSync(join(tmpdir(), prefix));
  const proc = spawn(binary, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', `--window-size=${windowSize}`, 'about:blank'], {
    stdio: 'ignore',
    // Its own process group, so teardown reaches the renderers, the GPU process and the crash handler too.
    detached: true,
  });
  const chrome = { proc, profile, port: '', browserWs: '' };
  // Until Chrome writes its port, or exits. A first start on a cold runner took 7 to 10 s (#1313), so the bound is 30 s; a Chrome that
  // exits is reported at once, with how it ended.
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  for (let i = 0; i < 300 && !chrome.browserWs && !exited(); i += 1) {
    await sleep(100);
    try {
      const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
      if (port?.trim() && path?.trim()) Object.assign(chrome, { port: port.trim(), browserWs: `ws://127.0.0.1:${port.trim()}${path.trim()}` });
    } catch {
      // not written yet
    }
  }
  if (!chrome.browserWs) {
    const how = exited() ? `it exited (${proc.signalCode ?? `code ${proc.exitCode}`})` : 'in 30 s';
    await stopChrome(chrome);
    throw new Error(`Chrome did not open its DevTools port: ${how}`);
  }
  return chrome;
}

function signal(proc: ChildProcess, sig: NodeJS.Signals) {
  try {
    process.kill(-proc.pid!, sig);
  } catch {
    // the group is gone
  }
}

function groupAlive(proc: ChildProcess): boolean {
  try {
    process.kill(-proc.pid!, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stops Chrome and every process of its group, waits until they have exited, then removes the profile. Never throws. */
export async function stopChrome(chrome: Pick<RealChrome, 'proc' | 'profile'> | null | undefined): Promise<void> {
  if (!chrome) return;
  const { proc, profile } = chrome;
  if (proc.pid !== undefined) {
    const exited = proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => proc.once('exit', () => r()));
    signal(proc, 'SIGTERM');
    const clean = await Promise.race([exited.then(() => true), sleep(5_000).then(() => false)]);
    if (!clean) {
      signal(proc, 'SIGKILL');
      await Promise.race([exited, sleep(5_000)]);
    }
    // The browser has exited; its children leave as their pipe to it closes. Wait for the group to be empty, then kill what is left.
    for (let i = 0; i < 50 && groupAlive(proc); i += 1) await sleep(100);
    if (groupAlive(proc)) {
      signal(proc, 'SIGKILL');
      for (let i = 0; i < 20 && groupAlive(proc); i += 1) await sleep(100);
    }
  }
  try {
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    process.stderr.write(`real-chrome: the profile ${profile} was left behind: ${(e as Error).message}\n`);
  }
}

/** The teardown's own time budget, for `afterAll(…, TEARDOWN_MS)`: SIGTERM 5 s, SIGKILL 5 s, the group 7 s, the removal's retries. */
export const TEARDOWN_MS = 30_000;
