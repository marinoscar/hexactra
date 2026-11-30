#!/usr/bin/env node
// End-to-end test of the fabric `upload_file` action (E57.15, #1149) on real, headful Chromium:
//
//   API client -> hexactra-control (transfer store) -> hexactra-agent (stages by handle)
//     -> native host -> Hexactra extension -> a page's file field -> the page's own server
//
// The page's server records every file it receives (name, size, sha256), so each step proves what a website would get.
// Most steps run on an unattended node (launch mode: the agent starts Chromium itself and stages beside its profiles
// directory). The native file dialog is proven on both kinds of node: an attended one (attach mode: a Chromium the test
// starts, staging in the state directory) and the unattended one. Chrome's own file picker refuses a file from inside the
// browser's profile directory, its cache directory, `~/.config` and `~/.local/share`, so a node stages outside all of
// them (#1174); a node set up to stage inside the cache shows the agent's honest refusal.
//
// Requirements (as tests/e2e/remote-control.e2e.mjs): built binaries in target/debug (or HEXACTRA_BIN_DIR), the built
// extension in apps/chrome-extension/dist, a Chromium that honours --load-extension in CHROMIUM_PATH, a display, and
// `xdotool` for the native file dialog step. Never headless.
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-upload.e2e.mjs

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { find } from './lib/files-harness.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const binDir = process.env.HEXACTRA_BIN_DIR ?? join(root, 'target', 'debug');
const extensionDir = join(root, 'apps', 'chrome-extension', 'dist');
const fixtureDir = join(root, 'tests', 'e2e', 'files-fixture');
const chromium = process.env.CHROMIUM_PATH;
const keep = process.env.HEXACTRA_E2E_KEEP === '1';

for (const b of ['hexactra-control', 'hexactra-agent', 'hexactra-native-host']) {
  if (!existsSync(join(binDir, b))) throw new Error(`missing binary ${join(binDir, b)}; run cargo build first`);
}
if (!existsSync(join(extensionDir, 'manifest.json'))) throw new Error('extension not built; run pnpm build');
if (!chromium || !existsSync(chromium)) throw new Error('set CHROMIUM_PATH to a Chromium binary');
const haveXdotool = spawnSync('xdotool', ['version']).status === 0;

const work = mkdtempSync(join(tmpdir(), 'hexactra-upload-e2e-'));
const token = 'e2e-token-' + crypto.randomBytes(12).toString('hex');
const profiles = join(work, 'profiles');
// An unattended node stages beside its profiles directory, per profile: never inside a profile.
const staging = join(work, 'hexactra-staging', 'default');
// Where nodes staged before #1174: nothing is written there any more.
const oldStaging = join(profiles, 'default', 'hexactra-files', 'staging');
const oldAttendedStaging = join(work, 'cache', 'hexactra', 'staging');
// An attended node stages in the person's state directory.
const attendedStaging = join(work, 'state', 'hexactra', 'staging');
const env = {
  ...process.env,
  HEXACTRA_API_TOKEN: token,
  HEXACTRA_BRIDGE_SOCKET: join(work, 'run', 'bridge.sock'),
  XDG_CONFIG_HOME: join(work, 'config'),
  // The control plane keeps its state and its transfer spool here, not in the developer's own.
  XDG_DATA_HOME: join(work, 'data'),
  // The browser's cache (Chrome's own file picker refuses a file from it).
  XDG_CACHE_HOME: join(work, 'cache'),
  // An attended node stages uploads here.
  XDG_STATE_HOME: join(work, 'state'),
  RUST_LOG: 'info',
};
const children = [];
const logs = {};
function start(name, cmd, args, extraEnv = {}) {
  const child = spawn(cmd, args, { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  logs[name] = '';
  const append = (d) => (logs[name] += d.toString());
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  children.push(child);
  return child;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// --- the website: serves the fixture and records what it is sent ---------------
const received = [];
const site = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/upload' && req.method === 'POST') {
    const hash = crypto.createHash('sha256');
    let size = 0;
    req.on('data', (d) => {
      hash.update(d);
      size += d.length;
    });
    req.on('end', () => {
      received.push({ case: url.searchParams.get('case'), name: url.searchParams.get('name'), n: Number(url.searchParams.get('n')), i: Number(url.searchParams.get('i')), trusted: url.searchParams.get('trusted'), size, sha256: hash.digest('hex') });
      res.writeHead(200).end('ok');
    });
    return;
  }
  const name = url.pathname === '/' ? 'upload.html' : url.pathname.replace(/^\/+/, '');
  const file = join(fixtureDir, name);
  if (name.includes('..') || !existsSync(file)) return void res.writeHead(404).end('not found');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(file));
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${site.address().port}`;

// --- the control plane's API ------------------------------------------------------
const controlPort = 20000 + Math.floor(Math.random() * 20000);
const controlUrl = `http://127.0.0.1:${controlPort}`;
const auth = { authorization: `Bearer ${token}` };
async function api(method, path, body, headers = {}) {
  const init = { method, headers: { ...auth, ...headers } };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) {
      init.body = body;
      init.headers['content-type'] = 'application/octet-stream';
    } else {
      init.body = JSON.stringify(body);
      init.headers['content-type'] = 'application/json';
    }
  }
  const r = await fetch(`${controlUrl}${path}`, init);
  const text = await r.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: r.status, body: json, text };
}

/** Everything the control plane answered for an upload: checked at the end for a node path. */
const answers = [];
const PART = 8 * 1024 * 1024;

/** Stage `bytes` as a complete `down` transfer of a session: what the console's files port does (#1150). */
async function transfer(sessionId, bytes) {
  const t = await api('POST', `/v1/sessions/${sessionId}/transfers`, { direction: 'down', size: bytes.length, sha256: sha256(bytes) });
  assert.ok(t.status === 200 || t.status === 201, t.text);
  for (let n = 0; n * PART < bytes.length || n === 0; n++) {
    if (bytes.length === 0) break;
    const p = await api('PUT', `/v1/transfers/${t.body.transfer_id}/parts/${n}`, bytes.subarray(n * PART, (n + 1) * PART));
    assert.equal(p.status, 200, p.text);
  }
  const c = await api('POST', `/v1/transfers/${t.body.transfer_id}/complete`, {});
  assert.equal(c.status, 200, c.text);
  assert.equal(c.body.state, 'complete');
  return t.body.transfer_id;
}
async function fileRef(sessionId, name, bytes) {
  return { transfer_id: await transfer(sessionId, bytes), name, size: bytes.length, sha256: sha256(bytes) };
}
async function act(sessionId, action, timeoutMs = 60_000) {
  const r = await api('POST', `/v1/sessions/${sessionId}/actions`, { action, timeout_ms: timeoutMs });
  assert.equal(r.status, 200, r.text);
  if (action.type === 'upload_file') answers.push(r.text);
  return r.body;
}
/** The names each session's successful uploads staged: they stay on the node until the session ends. */
const kept = new Map();
async function upload(sessionId, target, files, timeoutMs) {
  const op = await act(sessionId, { type: 'upload_file', target, files }, timeoutMs);
  if (op.state === 'succeeded') kept.set(sessionId, [...(kept.get(sessionId) ?? []), ...files.map((f) => f.name)]);
  return op;
}
async function evaluate(sessionId, script) {
  const op = await act(sessionId, { type: 'evaluate', script, await_promise: true });
  assert.equal(op.state, 'succeeded', JSON.stringify(op));
  return op.result.value;
}

/**
 * Every regular file under the node's staging directory. The node removes a session's directory when the session ends, at
 * any moment of this walk: `find` reads a directory that went away as empty (the ENOENT flake of #1189, #1151).
 */
const stagedFiles = (dir = staging) => find(dir);
/** The upload directories under a session's staging directory. */
function uploadDirs(sessionId) {
  const dir = join(staging, sessionId);
  try {
    return readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}
/** The staged files of a session, by name (a successful upload's files stay until the session ends). */
const stagedNames = (sessionId) => stagedFiles(join(staging, sessionId)).map((p) => p.split('/').pop()).sort();
/**
 * The node holds exactly the files of the session's successful uploads (the page reads them when its site sends them), each
 * private to the Chrome user; a failed upload left nothing.
 */
function assertStaged(sessionId) {
  assert.deepEqual(stagedNames(sessionId), [...(kept.get(sessionId) ?? [])].sort());
  for (const f of stagedFiles(join(staging, sessionId))) {
    assert.equal(statSync(f).mode & 0o777, 0o600, f);
    assert.equal(statSync(dirname(f)).mode & 0o777, 0o700, f);
  }
}
async function receivedFor(which, count, timeoutMs = 10_000) {
  await until(`${count} file(s) for ${which}`, () => received.filter((r) => r.case === which).length >= count, timeoutMs);
  return received.filter((r) => r.case === which).sort((a, b) => a.i - b.i);
}

const results = [];
async function step(name, fn) {
  const t = Date.now();
  await fn();
  results.push(name);
  console.log(`ok   ${name} (${Date.now() - t} ms)`);
}

let failed = false;
try {
  start('control', join(binDir, 'hexactra-control'), ['serve', '--bind', `127.0.0.1:${controlPort}`, '--public-url', controlUrl]);
  await until('control plane', () => fetch(`${controlUrl}/v1/health`).then((r) => r.ok).catch(() => false));

  // --- an attended node: the test's own Chromium, the agent attached to it ---------------------------------------
  /** Start an attended node (agent and Chromium, both with `extraEnv`), open the upload page in a session, run `fn`, stop both. */
  async function onAttendedNode(name, extraEnv, fn) {
    if (!haveXdotool) throw new Error('xdotool is not installed: the native file dialog step cannot run');
    const attached = start(`attached-agent-${name}`, join(binDir, 'hexactra-agent'), ['daemon', '--url', controlUrl, '--name', name, '--files-min-free-bytes', '1048576'], extraEnv);
    const userDataDir = join(work, `chrome-${name}`);
    const install = spawnSync('bash', [join(root, 'scripts', 'install-native-host.sh'), '--binary', join(binDir, 'hexactra-native-host'), '--user-data-dir', userDataDir, '--allow-root'], { env, encoding: 'utf8' });
    assert.equal(install.status, 0, install.stderr);
    const chromeArgs = [`--user-data-dir=${userDataDir}`, `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,1000'];
    if (process.getuid?.() === 0) chromeArgs.push('--no-sandbox');
    // This Chromium has the same environment as the agent, as on a person's desktop: the same cache directory.
    const chrome = start(`chromium-${name}`, chromium, [...chromeArgs, 'about:blank'], extraEnv);
    let attendedHost;
    await until('the attended node and its browser', async () => {
      attendedHost = (await api('GET', '/v1/hosts')).body?.hosts?.find((h) => h.name === name && h.online && h.browser_connected);
      return !!attendedHost;
    }, 60_000);
    const s = (await api('POST', '/v1/sessions', { host_id: attendedHost.id })).body.id;
    const nav = await act(s, { type: 'navigate', url: `${siteUrl}/upload.html` });
    assert.equal(nav.state, 'succeeded', JSON.stringify(nav));
    await fn(s);
    assert.equal((await api('DELETE', `/v1/sessions/${s}`)).status, 200);
    await until('the attended staging directory to be empty', () => stagedFiles(attendedStaging).length === 0, 20_000);
    for (const c of [chrome, attached]) {
      c.kill('SIGTERM');
      await new Promise((r) => (c.exitCode === null ? c.once('exit', r) : r()));
    }
    received.length = 0;
  }

  await step('mechanism `native_chooser` (attended node): showOpenFilePicker is answered through the native file dialog, typed with xdotool', async () => {
    await onAttendedNode('upload-e2e-attended', {}, async (s) => {
      const bytes = crypto.randomBytes(40_000);
      const op = await upload(s, { selector: '#openpicker' }, [await fileRef(s, 'picked file.bin', bytes)], 90_000);
      assert.equal(op.state, 'succeeded', JSON.stringify(op));
      // Nothing to read back on a page with no file input: the result says so.
      assert.deepEqual(op.result, { set: 1, mechanism: 'native_chooser', verified: false });
      const [got] = await receivedFor('openpicker', 1, 20_000);
      assert.equal(got.name, 'picked file.bin');
      assert.equal(got.size, bytes.length);
      assert.equal(got.sha256, sha256(bytes));
      assert.equal(await evaluate(s, 'window.__picker'), 'resolved');
      // An attended node stages in the person's state directory: never in their cache, never in their Chrome's profile.
      assert.deepEqual(stagedFiles(attendedStaging).map((f) => f.split('/').pop()), ['picked file.bin']);
      assert.equal(statSync(stagedFiles(attendedStaging)[0]).mode & 0o777, 0o600);
      assert.ok(!existsSync(oldAttendedStaging), 'nothing is staged in the cache directory');
      // A plain file field works there too, and the session's end removes what was staged.
      const plain = Buffer.from('attended input\n');
      const viaInput = await upload(s, { selector: '#f1' }, [await fileRef(s, 'plain.txt', plain)]);
      assert.deepEqual(viaInput.result, { set: 1, mechanism: 'input', verified: true });
      assert.equal((await receivedFor('f1', 1))[0].sha256, sha256(plain));
    });
  });

  await step('a node set up to stage where Chrome\'s picker refuses says so honestly, and closes the dialog it opened', async () => {
    // A state directory inside the cache directory: Chrome's own picker answers "this folder contains system files" for a
    // file from there. The agent reads that from the browser's process and never types a path that cannot work.
    const refusedState = join(work, 'cache', 'state');
    await onAttendedNode('upload-e2e-refused', { XDG_STATE_HOME: refusedState }, async (s) => {
      const op = await upload(s, { selector: '#openpicker' }, [await fileRef(s, 'never.bin', Buffer.from('never'))], 60_000);
      assert.equal(op.state, 'failed', JSON.stringify(op));
      assert.match(op.error, /^CHOOSER_NOT_FOUND: .*file picker/);
      // The native dialog was closed with Escape: the page's picker call ended, and the browser still answers.
      await until('the picker to be dismissed', async () => /user aborted/i.test(await evaluate(s, 'String(window.__picker)')), 15_000);
      assert.deepEqual(received, []);
      // The refused upload left nothing on the node.
      assert.deepEqual(stagedFiles(join(refusedState, 'hexactra', 'staging')), []);
      // A file field on the same node has no such rule.
      const plain = Buffer.from('a file field takes it\n');
      const viaInput = await upload(s, { selector: '#f1' }, [await fileRef(s, 'field.txt', plain)]);
      assert.deepEqual(viaInput.result, { set: 1, mechanism: 'input', verified: true });
      assert.equal((await receivedFor('f1', 1))[0].sha256, sha256(plain));
      kept.delete(s);
    });
  });

  // --- an unattended node: the agent launches Chromium on a profile it owns ---------------------------------------
  const agentArgs = [
    'daemon', '--url', controlUrl, '--name', 'upload-e2e-node',
    '--browser', chromium,
    '--profiles-dir', profiles,
    '--extension-dir', extensionDir,
    '--native-host', join(binDir, 'hexactra-native-host'),
    // The test's own disk may be nearly full; the floor is tested in Rust.
    '--files-min-free-bytes', '1048576',
    '--browser-arg=--disable-gpu',
    '--browser-arg=--window-size=1280,1000',
  ];
  if (process.getuid?.() === 0) agentArgs.push('--browser-arg=--no-sandbox');
  start('agent', join(binDir, 'hexactra-agent'), agentArgs);
  let host;
  await until('the node to register', async () => {
    host = (await api('GET', '/v1/hosts')).body?.hosts?.find((h) => h.name === 'upload-e2e-node' && h.online);
    return !!host;
  });

  let session;
  const fresh = async () => {
    received.length = 0;
    const op = await act(session, { type: 'navigate', url: `${siteUrl}/upload.html` });
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    await until('the frame to load', async () => (await evaluate(session, `!!document.getElementById('frame').contentDocument?.getElementById('framed')`)) === true);
  };

  await step('a session on the node opens the upload page in real Chromium', async () => {
    const s = await api('POST', '/v1/sessions', { host_id: host.id, profile: 'default' });
    assert.ok(s.status === 200 || s.status === 201, s.text);
    session = s.body.id;
    await fresh();
    assert.equal(await evaluate(session, 'navigator.webdriver'), false);
  });

  await step('<input type=file>: the server receives the exact bytes (sha256) and the name; the staged copy is private and stays for the page', async () => {
    const bytes = crypto.randomBytes(300_000);
    const op = await upload(session, { selector: '#f1' }, [await fileRef(session, 'quarterly report.pdf', bytes)]);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    assert.deepEqual(op.result, { set: 1, mechanism: 'input', verified: true });
    const [got] = await receivedFor('f1', 1);
    assert.equal(got.name, 'quarterly report.pdf');
    assert.equal(got.size, bytes.length);
    assert.equal(got.sha256, sha256(bytes));
    // The page's change event is the one a person's pick makes.
    assert.equal(got.trusted, 'true');
    // The page reads the file from the staged path when its site sends it, so it stays until the session ends.
    assertStaged(session);
    assert.equal(uploadDirs(session).length, 1);
  });

  await step('a file of three transfer parts (20 MiB) arrives whole', async () => {
    const bytes = crypto.randomBytes(20 * 1024 * 1024 + 17);
    const op = await upload(session, { selector: '#f1' }, [await fileRef(session, 'video.bin', bytes)], 120_000);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    const got = (await receivedFor('f1', 2, 30_000)).find((r) => r.name === 'video.bin');
    assert.equal(got.size, bytes.length);
    assert.equal(got.sha256, sha256(bytes));
    assertStaged(session);
  });

  await step('two files on a `multiple` input arrive in order; two files on a single input answer FIELD_SINGLE', async () => {
    await fresh();
    const a = Buffer.from('second in the alphabet, first in the pick\n');
    const b = Buffer.from('first in the alphabet, second in the pick\n');
    const op = await upload(session, { selector: '#fm' }, [await fileRef(session, 'zebra.txt', a), await fileRef(session, 'apple.txt', b)]);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    assert.deepEqual(op.result, { set: 2, mechanism: 'input', verified: true });
    const got = await receivedFor('fm', 2);
    assert.deepEqual(got.map((g) => [g.name, g.sha256, g.n]), [['zebra.txt', sha256(a), 2], ['apple.txt', sha256(b), 2]]);

    const single = await upload(session, { selector: '#f1' }, [await fileRef(session, 'one.txt', a), await fileRef(session, 'two.txt', b)]);
    assert.equal(single.state, 'failed');
    assert.match(single.error, /^FIELD_SINGLE: /);
    await sleep(500);
    assert.equal(received.filter((r) => r.case === 'f1').length, 0, 'Chrome would have set the first file');
    assertStaged(session);
  });

  await step('the field\'s accepted types are reported; a name that is not ASCII arrives as it is', async () => {
    await fresh();
    const bytes = Buffer.from('fecha,total\n2026-11-29,10\n');
    const name = 'año 報告 📄.csv';
    const op = await upload(session, { selector: '#pdf' }, [await fileRef(session, name, bytes)]);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    assert.deepEqual(op.result, { set: 1, mechanism: 'input', field_accepts: '.pdf,application/pdf', verified: true });
    const [got] = await receivedFor('pdf', 1);
    assert.equal(got.name, name);
    assert.equal(got.sha256, sha256(bytes));
  });

  await step('target resolution: a label, a point, a button in a shadow root and an input in a same-origin frame all reach their input', async () => {
    await fresh();
    const cases = [
      ['labelled', { selector: '#lab' }],
      ['shadowed', { selector: '#host >>> #pick' }],
      ['framed', { selector: '#frame >>> #framed' }],
    ];
    for (const [which, target] of cases) {
      const bytes = Buffer.from(`for ${which}\n`);
      const op = await upload(session, target, [await fileRef(session, `${which}.txt`, bytes)]);
      assert.equal(op.state, 'succeeded', `${which}: ${JSON.stringify(op)}`);
      assert.equal(op.result.mechanism, 'input', which);
      const [got] = await receivedFor(which, 1);
      assert.equal(got.sha256, sha256(bytes), which);
    }
    // By position (what a mark resolves to): the centre of the visible input.
    const at = await evaluate(session, `(() => { const r = document.getElementById('f1').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    const bytes = Buffer.from('by position\n');
    const op = await upload(session, at, [await fileRef(session, 'point.txt', bytes)]);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    assert.equal(op.result.mechanism, 'input');
    assert.equal((await receivedFor('f1', 1))[0].sha256, sha256(bytes));
  });

  await step('mechanism `chooser`: a styled button and an input made by script are answered with no native dialog, and no CDP domain stays enabled', async () => {
    await fresh();
    for (const [which, selector] of [['hidden', '#styled'], ['scripted', '#scripted']]) {
      const bytes = crypto.randomBytes(50_000);
      const op = await upload(session, { selector }, [await fileRef(session, `${which}.bin`, bytes)]);
      assert.equal(op.state, 'succeeded', `${which}: ${JSON.stringify(op)}`);
      assert.deepEqual(op.result, { set: 1, mechanism: 'chooser', verified: true }, which);
      const [got] = await receivedFor(which, 1);
      assert.equal(got.name, `${which}.bin`);
      assert.equal(got.sha256, sha256(bytes));
      assert.equal(got.trusted, 'true');
    }
    // Interception is off again: a click on the styled button now opens the real chooser path, which a later upload answers.
    const again = await upload(session, { selector: '#styled' }, [await fileRef(session, 'again.bin', Buffer.from('again'))]);
    assert.equal(again.state, 'succeeded', JSON.stringify(again));
    assertStaged(session);
  });

  await step('mechanism `drop`: two files dragged onto a drop zone arrive in order; a page that takes no file answers NO_FILE_FIELD and is not navigated away', async () => {
    await fresh();
    const a = crypto.randomBytes(10_000);
    const b = crypto.randomBytes(20_000);
    const op = await upload(session, { selector: '#zone' }, [await fileRef(session, 'first.bin', a), await fileRef(session, 'second.bin', b)]);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    assert.deepEqual(op.result, { set: 2, mechanism: 'drop', verified: true });
    const got = await receivedFor('zone', 2);
    assert.deepEqual(got.map((g) => [g.name, g.sha256, g.trusted]), [['first.bin', sha256(a), 'true'], ['second.bin', sha256(b), 'true']]);

    const none = await upload(session, { selector: '#plain' }, [await fileRef(session, 'x.txt', Buffer.from('x'))]);
    assert.equal(none.state, 'failed');
    assert.match(none.error, /^NO_FILE_FIELD: /);
    // Chrome opens a dropped file in the tab when a page does not take it: that never happened.
    assert.equal(await evaluate(session, 'location.pathname'), '/upload.html');
    const missing = await upload(session, { selector: '#does-not-exist' }, [await fileRef(session, 'x.txt', Buffer.from('x'))]);
    assert.match(missing.error, /^NO_FILE_FIELD: /);
    const off = await upload(session, { selector: '#off' }, [await fileRef(session, 'x.txt', Buffer.from('x'))]);
    assert.match(off.error, /^FIELD_DISABLED: /);
    assertStaged(session);
  });

  await step('a hostile transfer (wrong hash) is refused and nothing is set', async () => {
    await fresh();
    const chosen = Buffer.from('the file the owner chose....');
    const swapped = Buffer.from('other bytes, the same length');
    assert.equal(chosen.length, swapped.length);
    // The transfer holds other bytes than the action declares.
    const ref = { transfer_id: await transfer(session, swapped), name: 'contract.pdf', size: chosen.length, sha256: sha256(chosen) };
    const op = await upload(session, { selector: '#f1' }, [ref]);
    assert.equal(op.state, 'failed', JSON.stringify(op));
    assert.equal(op.error, "FILE_CORRUPT: a file's bytes do not have the sha256 the action declared");
    await sleep(700);
    assert.deepEqual(received, []);
    assert.equal(await evaluate(session, `document.getElementById('f1').files.length`), 0);
    // A refused upload leaves nothing on the node.
    assertStaged(session);
  });

  await step('a session cannot use another session\'s transfer', async () => {
    const other = (await api('POST', '/v1/sessions', { host_id: host.id, profile: 'default' })).body.id;
    const bytes = Buffer.from('the other session\'s file\n');
    const foreign = await fileRef(other, 'theirs.txt', bytes);
    const op = await upload(session, { selector: '#f1' }, [foreign]);
    assert.equal(op.state, 'failed');
    assert.equal(op.error, "TRANSFER_FAILED: a file's transfer is not a complete transfer to this session's node");
    await sleep(500);
    assert.deepEqual(received, []);
    // Its own session can.
    const nav = await act(other, { type: 'navigate', url: `${siteUrl}/upload.html` });
    assert.equal(nav.state, 'succeeded', JSON.stringify(nav));
    const own = await upload(other, { selector: '#f1' }, [foreign]);
    assert.equal(own.state, 'succeeded', JSON.stringify(own));
    assert.equal((await receivedFor('f1', 1))[0].sha256, sha256(bytes));
    // Ending the session removes its staging directory.
    assert.ok(existsSync(join(staging, other)), 'the other session staged under its own directory');
    assert.equal((await api('DELETE', `/v1/sessions/${other}`)).status, 200);
    await until('the ended session\'s staging directory to go', () => !existsSync(join(staging, other)), 20_000);
    await act(session, { type: 'tabs' });
  });

  await step('mechanism `native_chooser` (unattended node): showOpenFilePicker receives the staged file through the native file dialog, and the page reads the exact bytes', async () => {
    if (!haveXdotool) throw new Error('xdotool is not installed: the native file dialog step cannot run');
    await fresh();
    const bytes = crypto.randomBytes(70_000);
    const op = await upload(session, { selector: '#openpicker' }, [await fileRef(session, 'picked on the node.bin', bytes)], 90_000);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    assert.deepEqual(op.result, { set: 1, mechanism: 'native_chooser', verified: false });
    const [got] = await receivedFor('openpicker', 1, 20_000);
    assert.equal(got.name, 'picked on the node.bin');
    assert.equal(got.size, bytes.length);
    assert.equal(got.sha256, sha256(bytes));
    assert.equal(await evaluate(session, 'window.__picker'), 'resolved');
    // The file Chrome's picker took was staged beside the profiles directory, in the unattended layout.
    const picked = stagedFiles(join(staging, session)).filter((f) => f.endsWith('/picked on the node.bin'));
    assert.equal(picked.length, 1);
    assert.ok(picked[0].startsWith(join(work, 'hexactra-staging', 'default', session) + '/'), picked[0]);
    assert.deepEqual(readFileSync(picked[0]), bytes);
    assertStaged(session);
    // Nothing is staged under the profile or the cache directory (where nodes staged before #1174).
    assert.ok(!existsSync(oldStaging), 'nothing is staged inside the profile');
    assert.ok(!existsSync(oldAttendedStaging), 'nothing is staged in the cache directory');
  });

  await step('an old node answers `unsupported`, at once', async () => {
    // A host whose agent is older than the action: it names no capability on its poll.
    const reg = await api('POST', '/v1/hosts/register', { name: 'old-node', version: '0.1.0' });
    assert.ok(reg.status === 200 || reg.status === 201, reg.text);
    const oldHost = reg.body.host_id;
    const poll = () => api('GET', `/v1/hosts/${oldHost}/next?wait_ms=50&browser_connected=true&on_demand=true&commands=true&profiles=default&running=default`);
    assert.equal((await poll()).status, 204);
    const s = (await api('POST', '/v1/sessions', { host_id: oldHost, profile: 'default' })).body.id;
    const t = Date.now();
    const op = await upload(s, { selector: '#f1' }, [await fileRef(s, 'a.txt', Buffer.from('a'))]);
    assert.ok(Date.now() - t < 5_000, 'the answer must not wait for the deadline');
    assert.equal(op.state, 'failed');
    assert.match(op.error, /^unsupported: .*hexactra agent update/);
    // The old agent was never handed the action it could not read.
    assert.equal((await poll()).status, 204);
  });

  await step('no bytes and no node path are in any answer or in the agent\'s log; the staging directory is empty once the session ends', async () => {
    assert.ok(answers.length >= 20, `${answers.length} upload answers`);
    for (const a of answers) {
      assert.ok(!a.includes('hexactra-files') && !a.includes('hexactra-staging') && !a.includes(work), `a node path is in an answer: ${a}`);
    }
    assert.ok(!logs.agent.includes(`${staging}/`) && !logs['attached-agent-upload-e2e-attended'].includes(`${attendedStaging}/`), 'a staged path is in an agent log');
    for (const name of ['quarterly report', 'zebra.txt', 'contract.pdf', 'picked file', 'picked on the node', 'never.bin']) {
      for (const [who, log] of Object.entries(logs)) assert.ok(!log.includes(name), `the file name ${name} is in the ${who} log`);
    }
    assert.match(logs.agent, /upload files staged/);
    assertStaged(session);
    // The staging directories are private to the Chrome user.
    assert.equal(statSync(staging).mode & 0o777, 0o700);
    // The session ends: every staged file goes, and the staging directory is empty.
    assert.ok(stagedFiles().length > 0);
    assert.equal((await api('DELETE', `/v1/sessions/${session}`)).status, 200);
    await until('the staging directory to be empty', () => stagedFiles().length === 0 && !existsSync(join(staging, session)), 20_000);
    assert.deepEqual(readdirSync(staging), []);
    // The directory that holds every profile's staging is private too, and the profile holds no staging directory.
    assert.equal(statSync(dirname(staging)).mode & 0o777, 0o700);
    assert.ok(!existsSync(oldStaging));
  });
} catch (e) {
  failed = true;
  console.error(`\nFAILED: ${e.stack ?? e}`);
  for (const [name, log] of Object.entries(logs)) {
    console.error(`\n----- ${name} log (tail) -----\n${log.split('\n').slice(-40).join('\n')}`);
  }
} finally {
  for (const c of children.reverse()) if (c.exitCode === null) c.kill('SIGTERM');
  site.close();
  await sleep(1500);
  if (!keep) rmSync(work, { recursive: true, force: true });
}

console.log(`\n${results.length} steps passed${failed ? ', then a step failed' : ''}`);
process.exit(failed ? 1 : 0);
