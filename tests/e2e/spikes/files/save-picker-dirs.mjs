#!/usr/bin/env node
// Spike for #1148: which directories does Chrome's own Save picker (`showSaveFilePicker`) refuse to write into?
//
// One real, headful Chrome per case (never headless): a page calls `showSaveFilePicker` on a trusted click, the native
// dialog is typed into with `xdotool` (Ctrl+A in the name field, the full path, Return), the page writes the file and
// reports it, and this script reads the file from disk. The companion of `picker-dirs.mjs` (#1174), which measured
// `showOpenFilePicker`.
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/spikes/files/save-picker-dirs.mjs [filter]
//
// The window must be large (1280x1000 here): in a 900x600 window a picker rejected with `AbortError` at once.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const chrome = process.env.CHROMIUM_PATH;
if (!chrome) throw new Error('set CHROMIUM_PATH to a Chrome or Chromium binary');
if (spawnSync('xdotool', ['version']).status !== 0) throw new Error('xdotool is not installed');
const base = mkdtempSync(join(tmpdir(), 'hexactra-save-spike-'));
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
  res.end(`<body style="margin:0"><button id=b style="width:100vw;height:100vh">save</button><script>
  b.onclick = () => showSaveFilePicker({ suggestedName: 'suggested.txt' })
    .then(async (h) => { const w = await h.createWritable(); await w.write('bytes of ' + document.title); await w.close(); return fetch('/r?v=' + encodeURIComponent('wrote ' + h.name)); })
    .catch((e) => fetch('/r?v=' + encodeURIComponent('error ' + e)));
  </script>`);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${site.address().port}/`;

/** One Chrome with `home` as its HOME and `udd` as its profile; the Save picker is given `file`. */
async function trial(label, { home, udd, env = {}, file }) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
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
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    for (const [i, type] of ['mousePressed', 'mouseReleased'].entries()) ws.send(JSON.stringify({ id: i + 1, method: 'Input.dispatchMouseEvent', params: { type, x: 300, y: 200, button: 'left', clickCount: 1 } }));
    await sleep(3000);
    ws.close();
    const names = x('search', '--onlyvisible', '--name', '.').stdout.trim().split('\n').filter(Boolean).map((id) => `${id}:${x('getwindowname', id).stdout.trim()}`);
    const ids = x('search', '--onlyvisible', '--name', '^(Save|Warning)').stdout.trim().split('\n').filter(Boolean);
    if (!ids.length) out = `NO DIALOG (${answer}) windows: ${names.join(' | ')}`;
    else {
      x('windowfocus', ids.at(-1));
      await sleep(400);
      x('key', '--clearmodifiers', '--', 'ctrl+a');
      await sleep(300);
      x('type', '--clearmodifiers', '--delay', '8', '--', file);
      await sleep(300);
      x('key', '--clearmodifiers', '--', 'Return');
      for (let i = 0; i < 24 && answer === null; i++) await sleep(250);
      await sleep(300);
      let onDisk = null;
      try {
        onDisk = readFileSync(file, 'utf8');
      } catch {}
      let listing = [];
      try {
        listing = readdirSync(dirname(file));
      } catch {}
      if (answer !== null && onDisk !== null && onDisk.startsWith('bytes of')) out = `TAKEN (page: ${answer}; file on disk, dir holds ${JSON.stringify(listing)})`;
      else out = `REFUSED (page: ${answer}; on disk: ${JSON.stringify(onDisk)}; dir: ${JSON.stringify(listing)}; windows: ${x('search', '--onlyvisible', '--name', '.').stdout.trim().split('\n').filter(Boolean).map((id) => x('getwindowname', id).stdout.trim()).join(' | ')})`;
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
  // Where #1143 put a native save: under the download root, inside the profile in unattended mode.
  ['unattended: download root in the profile', { ...U, file: join(udd, 'hexactra-files/downloads/Hexactra/s/native-1/a.txt') }],
  ['~/.cache', { ...U, file: join(home, '.cache/hexactra/s/native-1/a.txt') }],
  ['~/.config', { ...U, file: join(home, '.config/hexactra/s/native-1/a.txt') }],
  ['~/.local/share', { ...U, file: join(home, '.local/share/hexactra/s/native-1/a.txt') }],
  ['~/.local/state', { ...U, file: join(home, '.local/state/hexactra/staging/s/native-1/a.txt') }],
  ['attended: a folder in Downloads', { ...U, file: join(home, 'Downloads/Hexactra/s/native-1/a.txt') }],
  ['unattended: beside the profiles (staging)', { ...U, file: join(home, 'hexactra-staging/default/s/native-1/saved file.txt') }],
  ['a name the page did not suggest, other ext', { ...U, file: join(home, 'hexactra-staging/default/s/native-2/other.bin') }],
  ['a non-ASCII name', { ...U, file: join(home, 'hexactra-staging/default/s/native-3/résumé 履歴書.txt') }],
];
const only = process.argv[2];
for (const [label, c] of cases) if (!only || label.includes(only)) await trial(label, c);
site.close();
rmSync(base, { recursive: true, force: true });
