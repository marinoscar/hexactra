#!/usr/bin/env node
// Spike for #1174: which directories does Chrome's own file picker (`showOpenFilePicker`) refuse a file from?
//
// One real, headful Chrome per case (never headless): a page calls `showOpenFilePicker` on a trusted click, the native
// dialog is typed into with `xdotool` (Ctrl+L, the path, Return), and the page reports the bytes it read. A refused
// file shows Chrome's bubble "can't open files in this folder because it contains system files" and the page's promise
// stays pending.
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/spikes/files/picker-dirs.mjs [filter]
//
// The window must be large (1280x1000 here): in a 900x600 window the picker rejected with `AbortError` at once and no
// dialog opened.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const chrome = process.env.CHROMIUM_PATH;
if (!chrome) throw new Error('set CHROMIUM_PATH to a Chrome or Chromium binary');
if (spawnSync('xdotool', ['version']).status !== 0) throw new Error('xdotool is not installed');
const base = mkdtempSync(join(tmpdir(), 'hexactra-picker-spike-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const x = (...a) => spawnSync('xdotool', a, { encoding: 'utf8' });

let answer = null;
const site = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/r') {
    answer = u.searchParams.get('v');
    return void res.end('ok');
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<body style="margin:0"><button id=b style="width:100vw;height:100vh">pick</button><script>
  b.onclick = () => showOpenFilePicker()
    .then(async (h) => fetch('/r?v=' + encodeURIComponent('read ' + await (await h[0].getFile()).text())))
    .catch((e) => fetch('/r?v=' + encodeURIComponent('error ' + e)));
  </script>`);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${site.address().port}/`;

/** One Chrome with `home` as its HOME and `udd` as its profile; the picker is given `file`. */
async function trial(label, { home, udd, env = {}, file }) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `bytes of ${label}`, { mode: 0o600 });
  mkdirSync(home, { recursive: true });
  answer = null;
  const e = { ...process.env, HOME: home, ...env };
  for (const k of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME']) if (!(k in env)) delete e[k];
  const port = 19000 + Math.floor(Math.random() * 1000);
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${udd}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,1000', '--window-position=0,0', url];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  const c = spawn(chrome, args, { env: e, stdio: 'ignore' });
  let out = 'REFUSED (no answer after the path was typed)';
  try {
    await sleep(5000);
    // A trusted click through the debugger, as the extension makes it (no CDP domain enabled).
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    for (const [i, type] of ['mousePressed', 'mouseReleased'].entries()) ws.send(JSON.stringify({ id: i + 1, method: 'Input.dispatchMouseEvent', params: { type, x: 300, y: 200, button: 'left', clickCount: 1 } }));
    await sleep(3000);
    ws.close();
    const ids = x('search', '--onlyvisible', '--name', '^(Open|Select a file)').stdout.trim().split('\n').filter(Boolean);
    if (!ids.length) out = `NO DIALOG (${answer})`;
    else {
      x('windowfocus', ids.at(-1));
      await sleep(400);
      x('key', '--clearmodifiers', '--', 'ctrl+l');
      await sleep(300);
      x('type', '--clearmodifiers', '--delay', '8', '--', file);
      await sleep(300);
      x('key', '--clearmodifiers', '--', 'Return');
      for (let i = 0; i < 16 && answer === null; i++) await sleep(250);
      if (answer !== null) out = answer === `read bytes of ${label}` ? 'TAKEN (the page read the exact bytes)' : `UNEXPECTED ${answer}`;
    }
  } finally {
    c.kill('SIGKILL');
    await sleep(700);
  }
  console.log(`${label.padEnd(44)} ${out}\n    ${file.replace(base, '<base>')}`);
}

const home = join(base, 'home'); // the node user's home, e.g. /var/lib/hexactra
const udd = join(home, 'profiles', 'default'); // an unattended profile
const U = { home, udd };
const cases = [
  ['profile (staging before #1174)', { ...U, file: join(udd, 'hexactra-files/staging/s/u/a.txt') }],
  ['~/.cache (attended staging before #1174)', { ...U, file: join(home, '.cache/hexactra/staging/s/u/a.txt') }],
  ['XDG_CACHE_HOME elsewhere', { ...U, env: { XDG_CACHE_HOME: join(base, 'xcache') }, file: join(base, 'xcache/hexactra/staging/s/u/a.txt') }],
  ['~/.cache with XDG_CACHE_HOME elsewhere', { ...U, env: { XDG_CACHE_HOME: join(base, 'xcache2') }, file: join(home, '.cache/hexactra/staging/s/u/a.txt') }],
  ['~/.config', { ...U, file: join(home, '.config/hexactra/staging/s/u/a.txt') }],
  ['XDG_CONFIG_HOME elsewhere', { ...U, env: { XDG_CONFIG_HOME: join(base, 'xconfig') }, file: join(base, 'xconfig/hexactra/staging/s/u/a.txt') }],
  ['~/.local/share', { ...U, file: join(home, '.local/share/hexactra/staging/s/u/a.txt') }],
  ['~/.local/share with XDG_DATA_HOME elsewhere', { ...U, env: { XDG_DATA_HOME: join(base, 'xdata2') }, file: join(home, '.local/share/hexactra/staging/s/u/a.txt') }],
  ['XDG_DATA_HOME elsewhere', { ...U, env: { XDG_DATA_HOME: join(base, 'xdata') }, file: join(base, 'xdata/hexactra/staging/s/u/a.txt') }],
  ['~/.local/state', { ...U, file: join(home, '.local/state/hexactra/staging/s/u/a.txt') }],
  ['XDG_STATE_HOME elsewhere', { ...U, env: { XDG_STATE_HOME: join(base, 'xstate') }, file: join(base, 'xstate/hexactra/staging/s/u/a.txt') }],
  ['~/.local/<other>', { ...U, file: join(home, '.local/hexactra/staging/s/u/a.txt') }],
  ['~/<a hidden folder>', { ...U, file: join(home, '.hexactra/staging/s/u/a.txt') }],
  ['~ itself', { ...U, file: join(home, 'a.txt') }],
  ['a folder in Downloads', { ...U, file: join(home, 'Downloads/Hexactra/s/1/a.txt') }],
  ['outside the home', { ...U, file: join(base, 'elsewhere/s/u/a.txt') }],
  // The layouts #1174 chose.
  ['unattended: beside the profiles', { ...U, file: join(home, 'hexactra-staging/default/s/u/picked file.bin') }],
  ['unattended, profiles in ~/.local/share: beside', { home, udd: join(home, '.local/share/hexactra/profiles/default'), file: join(home, '.local/share/hexactra/hexactra-staging/default/s/u/a.txt') }],
  ['unattended, profiles in ~/.local/share: state', { home, udd: join(home, '.local/share/hexactra/profiles/default'), file: join(home, '.local/state/hexactra/profile-staging/default/s/u/a.txt') }],
  ['attended: state', { home, udd: join(home, '.config/google-chrome'), file: join(home, '.local/state/hexactra/staging/s/u/a.txt') }],
];
const only = process.argv[2];
for (const [label, c] of cases) if (!only || label.includes(only)) await trial(label, c);
site.close();
rmSync(base, { recursive: true, force: true });
