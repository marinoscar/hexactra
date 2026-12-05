#!/usr/bin/env node
// End-to-end test of remote browser control (#177).
//
// Starts the real stack and drives a real Chromium through the CLI:
//
//   hexactra CLI / hexactra-mcp -> hexactra-control -> hexactra-agent -> native host
//     -> Hexactra extension in Chromium -> fixture page
//
// Requirements:
//   - built binaries in target/debug (or HEXACTRA_BIN_DIR):
//       hexactra, hexactra-control, hexactra-agent, hexactra-native-host, hexactra-mcp
//   - built extension in apps/chrome-extension/dist
//   - a Chromium that honours --load-extension (Chromium or Chrome for
//     Testing; branded Google Chrome does not), path in CHROMIUM_PATH
//   - a display: run under xvfb-run on headless machines
//
// Usage: CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/remote-control.e2e.mjs

import { spawn, spawnSync, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const binDir = process.env.HEXACTRA_BIN_DIR ?? join(root, 'target', 'debug');
const extensionDir = join(root, 'apps', 'chrome-extension', 'dist');
const fixtureDir = join(root, 'tests', 'e2e', 'remote-fixture');
const chromium = process.env.CHROMIUM_PATH;
const keep = process.env.HEXACTRA_E2E_KEEP === '1';

for (const b of ['hexactra-fabric', 'hexactra-control', 'hexactra-agent', 'hexactra-native-host', 'hexactra-mcp']) {
  if (!existsSync(join(binDir, b))) throw new Error(`missing binary ${join(binDir, b)}; run cargo build first`);
}
if (!existsSync(join(extensionDir, 'manifest.json'))) throw new Error('extension not built; run pnpm build');
if (!chromium || !existsSync(chromium)) throw new Error('set CHROMIUM_PATH to a Chromium binary');

const work = mkdtempSync(join(tmpdir(), 'hexactra-e2e-'));
const token = 'e2e-token-' + Math.random().toString(16).slice(2).padEnd(24, '0');
const socket = join(work, 'run', 'bridge.sock');
const userDataDir = join(work, 'chrome-profile');
const work_dir_profiles = join(work, 'launch-profiles');
// --- OTLP/JSON collector (#215): control and agents export here ------------
const otlp = { spans: [], raw: [] };
const collector = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    otlp.raw.push(body);
    try {
      const j = JSON.parse(body);
      for (const rs of j.resourceSpans ?? []) {
        const svc = (rs.resource?.attributes ?? []).find((a) => a.key === 'service.name')?.value?.stringValue;
        for (const ss of rs.scopeSpans ?? []) {
          for (const sp of ss.spans ?? []) otlp.spans.push({ svc, traceId: sp.traceId, name: sp.name });
        }
      }
    } catch {
      // metrics or an unparsable body: kept in raw only
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise((r) => collector.listen(0, '127.0.0.1', r));

const env = {
  ...process.env,
  OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`,
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
  OTEL_BSP_SCHEDULE_DELAY: '200',
  OTEL_METRIC_EXPORT_INTERVAL: '1000',
  HEXACTRA_API_TOKEN: token,
  HEXACTRA_BRIDGE_SOCKET: socket,
  XDG_CONFIG_HOME: join(work, 'config'),
  RUST_LOG: 'info',
};
const children = [];
const logs = {};

function start(name, cmd, args, extraEnv = {}) {
  const child = spawn(cmd, args, { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  logs[name] = '';
  const append = (d) => {
    logs[name] += d.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  children.push(child);
  return child;
}

function stop(child) {
  if (child.exitCode === null) child.kill('SIGTERM');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- fixture site ----------------------------------------------------------
const DOWNLOAD_BODY = 'id,total\n1,10\n2,32\n';
// 20 MiB that differ from megabyte to megabyte, so a part put in the wrong place changes the hash.
const LARGE_BODY = Buffer.alloc(20 * 1024 * 1024);
for (let i = 0; i < LARGE_BODY.length; i += 4096) LARGE_BODY.writeUInt32LE((i * 2654435761) >>> 0, i);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fixture = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/files/report.csv') {
    // A download (E57.9, #1143).
    res.writeHead(200, {
      'content-type': 'text/csv',
      'content-disposition': 'attachment; filename="report.csv"',
    });
    res.end(DOWNLOAD_BODY);
    return;
  }
  if (path === '/files/large.bin') {
    // A file of several transfer parts (E57.11, #1145): 20 MiB, three parts of 8 MiB.
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="large.bin"', 'content-length': String(LARGE_BODY.length) });
    res.end(LARGE_BODY);
    return;
  }
  if (path === '/files/big.bin') {
    // A response that declares 600 MiB (#1144): more than a node accepts. A few bytes are sent and the rest never comes.
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"', 'content-length': String(600 * 1024 * 1024) });
    res.write(Buffer.alloc(64 * 1024, 1));
    return;
  }
  const file = join(fixtureDir, path === '/' ? 'index.html' : path.replace(/^\/+/, ''));
  if (!file.startsWith(fixtureDir) || !existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': extname(file) === '.html' ? 'text/html' : 'text/plain' });
  res.end(readFileSync(file));
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${fixture.address().port}`;

// --- CLI helper ------------------------------------------------------------
const controlPort = 20000 + Math.floor(Math.random() * 20000);
const controlUrl = `http://127.0.0.1:${controlPort}`;

// Async on purpose: the fixture server runs in this process, so blocking the
// event loop (spawnSync) would stop it from serving the browser.
function cli(...args) {
  return new Promise((resolve) => {
    execFile(
      join(binDir, 'hexactra-fabric'),
      ['--url', controlUrl, ...args],
      { env, encoding: 'utf8', timeout: 60_000 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, out: stdout ?? '', err: stderr ?? '' });
      },
    );
  });
}

async function ok(...args) {
  const r = await cli(...args);
  assert.equal(r.code, 0, `hexactra-fabric ${args.join(' ')} failed:\n${r.err}${r.out}`);
  return r.out;
}

async function until(what, fn, timeoutMs = 30_000, last = () => undefined) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) {
      const seen = last();
      throw new Error(`timed out waiting for ${what}${seen === undefined ? '' : `; last seen: ${JSON.stringify(seen)}`}`);
    }
    await sleep(500);
  }
}


// Minimal MCP stdio client.
function mcpClient(extraEnv = {}) {
  const proc = spawn(join(binDir, 'hexactra-mcp'), [], {
    env: { ...env, HEXACTRA_URL: controlUrl, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(proc);
  let buf = '';
  const pending = new Map();
  proc.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  let nextId = 1;
  const rpc = (method, params, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const t = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = async (name, args, timeoutMs) => (await rpc('tools/call', { name, arguments: args }, timeoutMs)).result;
  return { proc, rpc, call };
}

// A webhook receiver playing the person's channel (chat bot, automation):
// verifies Standard Webhooks signatures and answers handoffs from the payload.
// With `auto: false` it only records events; the test answers with the
// response token each `handoff.created` event carries.
async function startChannel({ auto = true } = {}) {
  const state = { secret: null, events: [], badSignatures: 0 };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const key = Buffer.from((state.secret ?? '').replace(/^whsec_/, ''), 'base64');
      const signed = `${req.headers['webhook-id']}.${req.headers['webhook-timestamp']}.${raw}`;
      const expected = 'v1,' + crypto.createHmac('sha256', key).update(signed).digest('base64');
      if (req.headers['webhook-signature'] !== expected) {
        state.badSignatures += 1;
        res.writeHead(401).end();
        return;
      }
      res.writeHead(204).end();
      const event = JSON.parse(raw);
      state.events.push(event);
      if (!auto || event.type !== 'handoff.created') return;
      const h = event.data.handoff;
      const answer = { channel: 'e2e-channel', response_token: event.data.respond.token };
      if (h.input === 'secret') answer.value = '424242';
      if (h.input === 'text') answer.value = 'from the channel';
      if (h.input === 'choice') answer.value = h.choices[0].id;
      // A person takes a moment to answer.
      const delay = h.kind === 'captcha' ? 2_000 : 300;
      setTimeout(() => {
        fetch(event.data.respond.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(answer),
        }).catch(() => undefined);
      }, delay);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${server.address().port}/hook`;
  state.close = () => server.close();
  return state;
}

const visits = (text) => Number((/visits: (\d+)/.exec(text) ?? [])[1] ?? 0);

const results = [];
async function step(name, fn) {
  const t = Date.now();
  await fn();
  results.push(`ok   ${name} (${Date.now() - t} ms)`);
  console.log(`ok   ${name}`);
}

let failed = false;
try {
  // --- stack -----------------------------------------------------------------
  start('control', join(binDir, 'hexactra-control'), [
    'serve',
    '--bind',
    `127.0.0.1:${controlPort}`,
    '--public-url',
    controlUrl,
    // The test's webhook receiver listens on loopback over http.
    '--webhook-allow-insecure',
  ]);
  await until('control plane', () => fetch(`${controlUrl}/v1/health`).then((r) => r.ok).catch(() => false));

  // The attach-mode Chromium stands for a person's own Chrome. Its download directory is "the person's setting":
  // written here before its first start, and named to the agent, which never writes a preference in this mode (#1143).
  const personDownloads = join(work, 'person-downloads');
  mkdirSync(join(userDataDir, 'Default'), { recursive: true });
  writeFileSync(join(userDataDir, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: personDownloads, prompt_for_download: false } }));
  const startAgent = () =>
    start('agent', join(binDir, 'hexactra-agent'), ['daemon', '--url', controlUrl, '--name', 'e2e-host'], { HEXACTRA_DOWNLOADS_DIR: personDownloads });
  let agent = startAgent();

  const install = spawnSync(
    'bash',
    [
      join(root, 'scripts', 'install-native-host.sh'),
      '--binary',
      join(binDir, 'hexactra-native-host'),
      '--user-data-dir',
      userDataDir,
      '--allow-root',
    ],
    { env, encoding: 'utf8' },
  );
  assert.equal(install.status, 0, install.stderr);

  const chromeArgs = [
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,900',
    // Only this test reads it, to look at the extension's own state (#1142).
    // No Hexactra client ever talks to a debugging port.
    '--remote-debugging-port=0',
  ];
  // Chromium refuses to run as root with its sandbox (containers only).
  if (process.getuid?.() === 0) chromeArgs.push('--no-sandbox');
  chromeArgs.push('about:blank');
  const attachedChromium = start('chromium', chromium, chromeArgs);

  // Evaluate an expression in the Hexactra extension's service worker (test only).
  async function evaluateIn(target, expression) {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    try {
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('cannot reach the service worker')), { once: true });
      });
      const answer = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('the service worker did not answer')), 10_000);
        ws.addEventListener('message', (m) => {
          const msg = JSON.parse(m.data);
          if (msg.id === 1) {
            clearTimeout(t);
            resolve(msg);
          }
        });
      });
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      const msg = await answer;
      assert.ok(!msg.error && !msg.result.exceptionDetails, JSON.stringify(msg));
      return msg.result.result.value;
    } finally {
      ws.close();
    }
  }
  async function inServiceWorker(expression) {
    const port = readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    // Chromium runs service workers of its own built-in extensions too.
    for (const t of targets) {
      if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
      const name = await evaluateIn(t, 'chrome.runtime.getManifest().name').catch(() => undefined);
      if (name === 'Hexactra AI') return evaluateIn(t, expression);
    }
    assert.fail(`no Hexactra service worker among ${targets.map((t) => `${t.type} ${t.url}`).join(', ')}`);
  }

  // --- scenario --------------------------------------------------------------
  await step('extension connects through the native host to the agent', async () => {
    await until('browser connected', async () => /browser=true/.test((await cli('status')).out), 45_000);
  });

  await step('navigate opens the fixture page', async () => {
    const out = await ok('navigate', `${site}/index.html`);
    assert.match(out, /Hexactra Fixture Home/);
  });

  await step('elements lists interactive elements with selectors', async () => {
    const out = await ok('elements');
    assert.match(out, /#q/);
    assert.match(out, /#next/);
  });

  await step('type with submit fills the input and submits the form', async () => {
    await ok('type', '#q', 'hello hexactra', '--submit');
    const out = await ok('text', '--selector', '#out');
    assert.match(out, /searched: hello hexactra/);
  });

  await step('click runs page handlers', async () => {
    await ok('click', '#counter');
    await ok('click', '#counter');
    assert.match(await ok('text', '--selector', '#counter'), /Clicked 2/);
  });

  await step('scroll moves the page', async () => {
    assert.match(await ok('scroll', '--dy', '800'), /y=8\d\d/);
  });

  await step('screenshot returns a JPEG', async () => {
    const file = join(work, 'shot.jpg');
    await ok('screenshot', '-o', file);
    const bytes = readFileSync(file);
    assert.ok(bytes.length > 1000, 'screenshot too small');
    assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  });

  await step('click a link, then wait for late content', async () => {
    await ok('click', '#next');
    await ok('wait-for', '#arrived', '--wait-ms', '10000');
    assert.match(await ok('text'), /Arrived after a delay/);
  });

  await step('tabs and history work', async () => {
    assert.match(await ok('tabs'), /Hexactra Fixture Next/);
    // Chrome skips history entries created by script navigation without a
    // user gesture (the synthetic link click above), so check history across
    // browser-initiated navigations.
    await ok('navigate', `${site}/index.html`);
    await ok('navigate', `${site}/next.html`);
    await ok('back');
    assert.match(await ok('text', '--selector', 'h1'), /Fixture home/);
    await ok('forward');
    assert.match(await ok('text', '--selector', 'h1'), /Next page/);
  });

  await step('a missing element fails with a clear error', async () => {
    const r = await cli('click', '#does-not-exist');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /no element matches #does-not-exist/);
  });

  await step('javascript: URLs are refused (use evaluate)', async () => {
    const r = await cli('navigate', 'javascript:alert(1)');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /use the evaluate action/);
  });

  await step('allowed sites (#508): the browser blocks a page that navigates itself elsewhere, and reports it', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const act = (session, action) => api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: 30000 });
    assert.equal((await api('POST', '/v1/sessions', { allowed_domains: ['*.bad'] })).status, 400);
    const confined = (await api('POST', '/v1/sessions', { label: 'confined', allowed_domains: ['127.0.0.1'] })).body;
    assert.deepEqual(confined.allowed_domains, ['127.0.0.1']);
    // The agent asks for another host: refused before the browser moves.
    const direct = (await act(confined.id, { type: 'navigate', url: site.replace('127.0.0.1', 'localhost') + '/next.html' })).body;
    assert.equal(direct.state, 'failed', JSON.stringify(direct));
    assert.match(direct.error, /navigation_blocked: localhost/);
    assert.deepEqual(direct.navigation_blocked.map((b) => b.host), ['localhost']);
    // The page sends itself to another host: the browser blocks it.
    const nav = (await act(confined.id, { type: 'navigate', url: `${site}/redirect.html` })).body;
    assert.equal(nav.state, 'succeeded', JSON.stringify(nav));
    let blocked = nav.navigation_blocked ?? [];
    await until('blocked navigation reported', async () => {
      const r = (await act(confined.id, { type: 'tabs' })).body;
      blocked = blocked.concat(r.navigation_blocked ?? []);
      return blocked.some((b) => b.host === 'localhost');
    }, 15_000);
    const tabs = (await act(confined.id, { type: 'tabs' })).body.result.tabs;
    assert.ok(!tabs.some((t) => /Hexactra Fixture Next/.test(t.title ?? '')), JSON.stringify(tabs));
    await api('DELETE', `/v1/sessions/${confined.id}`);
    // The next unconfined action lifts the rule: the same redirect now lands.
    await ok('navigate', `${site}/redirect.html`);
    await until('redirect lands when unconfined', async () => /Hexactra Fixture Next/.test((await cli('tabs')).out), 15_000);
  });

  await step('run recording (#755): record a tab through the whole chain and get real VP8 frames back', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const sess = (await api('POST', '/v1/sessions', { label: 'record' })).body;
    const act = async (action) => {
      const r = (await api('POST', `/v1/sessions/${sess.id}/actions`, { action, timeout_ms: 30000 })).body;
      assert.equal(r?.state, 'succeeded', `${action.type}: ${JSON.stringify(r)}`);
      return r.result ?? {};
    };
    const bytesOf = async (res) => {
      if (!res.artifact_id) return Buffer.alloc(0);
      const r = await fetch(`${controlUrl}/v1/artifacts/${res.artifact_id}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      return Buffer.from(await r.arrayBuffer());
    };
    await act({ type: 'navigate', url: `${site}/` });
    const { recording_id } = await act({ type: 'record_start', max_width: 800 });
    assert.match(recording_id, /^rec-[0-9a-f]+$/);
    const parts = [];
    for (let i = 0; i < 6; i++) {
      // Make the page repaint: the screencast only sends changed frames.
      await act({ type: 'evaluate', script: `document.body.style.background = '${i % 2 ? '#fde' : '#def'}'; document.title = 'rec ${i}'; 1` });
      await new Promise((r) => setTimeout(r, 400));
      if (i % 2 === 1) parts.push(await bytesOf(await act({ type: 'record_pull', recording_id })));
    }
    const last = await act({ type: 'record_stop', recording_id });
    assert.equal(last.done, true, JSON.stringify(last));
    parts.push(await bytesOf(last));
    const stream = Buffer.concat(parts);
    // The HXR1 stream (apps/chrome-extension/src/recording-format.ts): a header, then one record per encoded frame.
    assert.equal(stream.subarray(0, 4).toString('ascii'), 'HXR1', `no recording header (${stream.length} bytes, last ${JSON.stringify(last)})`);
    let at = 9 + stream.readUInt8(8);
    let frames = 0;
    let keys = 0;
    while (at + 10 <= stream.length) {
      if (stream[at] !== 1) break;
      keys += stream[at + 1] & 1;
      at += 10 + stream.readUInt32BE(at + 6);
      frames++;
    }
    assert.ok(frames >= 3, `only ${frames} frame(s) recorded`);
    assert.ok(keys >= 1, 'no key frame');
    writeFileSync(join(work, 'recording.hxr'), stream);
    await api('DELETE', `/v1/sessions/${sess.id}`);
  });

  await step('live view (#1300): live_frame through the whole chain, ~10 fps while the page moves, beside a long action, a change shown in under a second', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const sess = (await api('POST', '/v1/sessions', { label: 'live' })).body;
    const act = async (action, timeout_ms = 30000) => {
      const r = (await api('POST', `/v1/sessions/${sess.id}/actions`, { action, timeout_ms })).body;
      assert.equal(r?.state, 'succeeded', `${action.type}: ${JSON.stringify(r)}`);
      return r.result ?? {};
    };
    // Never kept: no async queueing of a live frame.
    assert.equal((await api('POST', `/v1/sessions/${sess.id}/actions?async=true`, { action: { type: 'live_frame' } })).status, 400);
    await act({ type: 'navigate', url: `${site}/` });
    await act({ type: 'evaluate', script: `const d = document.createElement('div'); d.id = 'spin'; d.style.cssText = 'width:120px;height:120px;border:16px solid #ddd;border-top-color:#36c;border-radius:50%;animation:hxspin .8s linear infinite'; const st = document.createElement('style'); st.textContent = '@keyframes hxspin { to { transform: rotate(360deg) } }'; document.head.append(st); document.body.prepend(d); 1` });
    let seq = 0;
    const frames = [];
    const ask = async () => {
      const started = Date.now();
      const r = await act({ type: 'live_frame', after: seq, wait_ms: 800, max_width: 1920, quality: 85 }, 5000);
      assert.equal(r.artifact_id, undefined, 'a live frame is never stored as an artifact');
      if (r.data && r.seq > seq) {
        seq = r.seq;
        frames.push({ at: Date.now(), captured: r.captured_at, data: r.data, width: r.width });
        const left = 100 - (Date.now() - started);
        if (left > 0) await sleep(left);
      }
      return r;
    };
    const watch = async (ms) => {
      const from = frames.length;
      const until = Date.now() + ms;
      while (Date.now() < until) await ask();
      return frames.slice(from);
    };
    await watch(800);
    // A long action runs in the session meanwhile (a wait_for that never matches): the live view does not wait for it.
    const long = api('POST', `/v1/sessions/${sess.id}/actions`, { action: { type: 'wait_for', selector: '#never-there', timeout_ms: 3500 }, timeout_ms: 15000 });
    const moving = await watch(3000);
    await long;
    const fps = moving.length / 3;
    const lat = moving.map((f) => f.at - f.captured).sort((a, b) => a - b);
    await act({ type: 'evaluate', script: `document.getElementById('spin').remove(); 1` });
    await watch(1200);
    const changes = [];
    for (let i = 0; i < 5; i++) {
      const before = frames.at(-1).data;
      const t0 = Date.now();
      await act({ type: 'evaluate', script: `document.body.style.background = '${['#cfe', '#fce', '#ecf', '#efc', '#cef'][i]}'; 1` });
      for (;;) {
        await ask();
        if (frames.at(-1).data !== before) break;
        assert.ok(Date.now() - t0 < 5000, 'the change never showed');
      }
      changes.push(Date.now() - t0);
    }
    changes.sort((a, b) => a - b);
    const kbps = Math.round(moving.reduce((n, f) => n + (f.data.length * 3) / 4, 0) / 3 / 1024);
    console.log('live view through the fabric ' + JSON.stringify({ fps: +fps.toFixed(1), captureToConsoleMedianMs: lat[Math.floor(lat.length / 2)], captureToConsoleP90Ms: lat[Math.floor(lat.length * 0.9)], changeToFrameMs: changes, width: moving.at(-1)?.width, kbPerSec: kbps }));
    assert.ok(fps >= 5, `only ${fps} fps while the page moves`);
    assert.ok(changes[2] < 1000, `a change took ${changes[2]} ms to show`);
    await api('DELETE', `/v1/sessions/${sess.id}`);
  });

  await step('full powers (#366): JavaScript, trusted input by position, marked screenshots and the desktop', async () => {
    const mcp = mcpClient();
    await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
    mcp.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const call = async (name, args) => {
      const r = await mcp.call(name, args);
      assert.equal(r.isError, false, `${name}: ${JSON.stringify(r)}`);
      return r;
    };
    const value = async (script) => JSON.parse((await call('browser_evaluate', { script })).content[0].text).value;

    // A fresh page, a listener that records whether clicks are trusted, and the button's center.
    await call('browser_navigate', { url: `${site}/index.html` });
    assert.equal(await value('document.title'), 'Hexactra Fixture Home');
    const at = await value(`scrollTo(0, 0);
      window.__trusted = [];
      document.querySelector('#counter').addEventListener('click', (e) => window.__trusted.push(e.isTrusted));
      const r = document.querySelector('#counter').getBoundingClientRect();
      ({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })`);
    assert.ok(at.x > 0 && at.y > 0, JSON.stringify(at));

    await call('browser_click_at', { x: at.x, y: at.y });
    assert.match(await value("document.querySelector('#counter').textContent"), /Clicked 1/);
    assert.deepEqual(await value('window.__trusted'), [true], 'click_at must reach the page as a trusted event');

    // Real typing at the focus, then Enter submits the form.
    await call('browser_click', { selector: '#q' });
    await call('browser_type_keys', { text: 'typed by keys' });
    await call('browser_key', { key: 'Enter' });
    assert.match(await value("document.querySelector('#out').textContent"), /searched: typed by keys/);

    // Top-level await works; a thrown error fails the call with its message.
    assert.equal(await value('await new Promise((r) => setTimeout(() => r(42), 50))'), 42);
    const thrown = await mcp.call('browser_evaluate', { script: 'nope()' });
    assert.equal(thrown.isError, true);
    assert.match(thrown.content[0].text, /nope is not defined/);

    // A marked screenshot: the image, plus the numbered marks with selectors.
    const shot = await call('browser_screenshot', { marks: true });
    assert.equal(shot.content[0].type, 'image');
    assert.match(shot.content[1].text, /marks: .*#counter/);
    // The overlay is gone afterwards.
    assert.equal(await value("document.getElementById('__hexactra_marks__')"), null);

    // The node's desktop, through the host agent (xdotool + ImageMagick on the CI display).
    const desk = await call('browser_desktop_screenshot', {});
    assert.equal(desk.content[0].type, 'image');
    assert.ok(desk.content[0].data.length > 1000);
    await call('browser_desktop_move', { x: 10, y: 10 });
    mcp.proc.stdin.end();
  });

  await step('an MCP client operates the browser through hexactra-mcp', async () => {
    const mcp = spawn(join(binDir, 'hexactra-mcp'), [], {
      env: { ...env, HEXACTRA_URL: controlUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(mcp);
    let buf = '';
    const pending = new Map();
    mcp.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const msg = JSON.parse(line);
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
      }
    });
    let nextId = 1;
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const t = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 60_000);
        pending.set(id, (m) => {
          clearTimeout(t);
          resolve(m);
        });
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'hexactra');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await rpc('tools/list', {});
    assert.ok(list.result.tools.some((t) => t.name === 'browser_navigate'));

    const nav = await rpc('tools/call', { name: 'browser_navigate', arguments: { url: `${site}/index.html` } });
    assert.equal(nav.result.isError, false, JSON.stringify(nav));
    assert.match(nav.result.content[0].text, /Hexactra Fixture Home/);

    const typed = await rpc('tools/call', { name: 'browser_type', arguments: { selector: '#q', text: 'from mcp', submit: true } });
    assert.equal(typed.result.isError, false, JSON.stringify(typed));
    const text = await rpc('tools/call', { name: 'browser_text', arguments: { selector: '#out' } });
    assert.match(text.result.content[0].text, /searched: from mcp/);

    const shot = await rpc('tools/call', { name: 'browser_screenshot', arguments: {} });
    assert.equal(shot.result.content[0].type, 'image');
    assert.equal(shot.result.content[0].mimeType, 'image/jpeg');
    assert.ok(shot.result.content[0].data.length > 1000);

    const bad = await rpc('tools/call', { name: 'browser_click', arguments: { selector: '#nope' } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /no element matches #nope/);
    mcp.stdin.end();
  });

  await step('a webhook channel answers handoffs for the CLI and an MCP agent', async () => {
    const channel = await startChannel();
    try {
      const added = JSON.parse(await ok('--json', 'webhook', 'add', channel.url, '--description', 'e2e channel'));
      channel.secret = added.secret;
      assert.match(channel.secret, /^whsec_/);

      // CLI: a choice answered by the channel.
      const out = await ok(
        'handoff', 'request', '--kind', 'confirmation', '--prompt', 'Approve the test purchase?',
        '--input', 'choice', '--choice', 'Approve', '--choice', 'Reject', '--wait', '--timeout-s', '60',
      );
      assert.match(out, /completed via e2e-channel/);
      assert.match(out, /Approve/);

      // While a handoff is open, browser actions are paused.
      const id = (await ok('handoff', 'request', '--kind', 'captcha', '--prompt', 'Solve the CAPTCHA')).trim();
      const blocked = await cli('text');
      assert.notEqual(blocked.code, 0);
      assert.match(blocked.err, /handoff_pending/);
      assert.match(await ok('handoff', 'show', id, '--wait-s', '20'), /Completed/);
      await ok('text');

      // MCP agent: asks for a one-time code and types it into the page.
      const { proc, rpc, call } = mcpClient();
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
      assert.equal((await call('browser_navigate', { url: `${site}/index.html` })).isError, false);
      const asked = await call('browser_request_human', {
        kind: 'code',
        prompt: 'Enter the verification code sent to your phone',
        input: 'secret',
        timeout_s: 60,
      }, 90_000);
      assert.equal(asked.isError, false, JSON.stringify(asked));
      // The model never sees the secret: it is withheld, and the fabric
      // types it with browser_type_secret (#287).
      assert.ok(!JSON.stringify(asked).includes('424242'), JSON.stringify(asked));
      const outcome = JSON.parse(asked.content[0].text.split('\n').find((l) => l.startsWith('{')));
      assert.equal(outcome.value_withheld, true);
      assert.equal(outcome.value, undefined);
      const typedSecret = await call('browser_type_secret', { handoff_id: outcome.handoff_id, selector: '#q', submit: true });
      assert.equal(typedSecret.isError, false, JSON.stringify(typedSecret));
      assert.ok(!JSON.stringify(typedSecret).includes('424242'));
      // The page got it. Reading the page back says so, but not the value: the
      // extension replaces a typed secret with [secret] in what it reads (E49.3,
      // #960). It replaces only the exact value, so "[secret]" here proves the
      // page holds exactly the code.
      const readBack = (await call('browser_text', { selector: '#out' })).content[0].text;
      assert.match(readBack, /searched: \[secret\]/);
      assert.ok(!readBack.includes('424242'), readBack);
      const again = await call('browser_type_secret', { handoff_id: outcome.handoff_id, selector: '#q' });
      assert.equal(again.isError, true);
      assert.match(again.content[0].text, /secret_unavailable/);
      proc.stdin.end();

      // CLI: a secret answered by the channel, typed with type-secret; the
      // operation view and the handoff never carry the value.
      const waited = await ok(
        'handoff', 'request', '--kind', 'code', '--prompt', 'Enter the code', '--input', 'secret',
        '--wait', '--timeout-s', '60',
      );
      assert.ok(!waited.includes('424242'), waited);
      const secretId = (/handoff type-secret ([0-9a-f-]{36})/.exec(waited) ?? [])[1];
      assert.ok(secretId, waited);
      await ok('navigate', `${site}/index.html`);
      const typedOp = JSON.parse(await ok('--json', 'handoff', 'type-secret', secretId, '--selector', '#q', '--submit'));
      assert.equal(typedOp.state, 'succeeded');
      assert.equal(typedOp.action.type, 'type_secret');
      const auth = { headers: { authorization: `Bearer ${token}` } };
      const opView = await (await fetch(`${controlUrl}/v1/operations/${typedOp.id}`, auth)).text();
      const handoffView = await (await fetch(`${controlUrl}/v1/handoffs/${secretId}`, auth)).text();
      for (const [what, body] of [['type-secret output', JSON.stringify(typedOp)], ['operation view', opView], ['handoff view', handoffView]]) {
        assert.ok(!body.includes('424242'), `${what} leaks the secret: ${body}`);
      }
      const cliReadBack = await ok('text', '--selector', '#out');
      assert.match(cliReadBack, /searched: \[secret\]/);
      assert.ok(!cliReadBack.includes('424242'), cliReadBack);

      // The handoff.created event carried the page the agent was on.
      const codeEvent = channel.events.find((e) => e.type === 'handoff.created' && e.data.handoff.kind === 'code');
      assert.equal(codeEvent.data.handoff.page.title, 'Hexactra Fixture Home');
      // The secret never travelled in an event.
      assert.ok(!JSON.stringify(channel.events).includes('424242'));
      assert.equal(channel.badSignatures, 0);
      assert.match(await ok('webhook', 'deliveries', added.webhook.id), /succeeded/);
    } finally {
      channel.close();
    }
  });

  await step('typed questions: every public type gets a typed, validated answer', async () => {
    const channel = await startChannel({ auto: false });
    try {
      const added = JSON.parse(await ok('--json', 'webhook', 'add', channel.url, '--event', 'handoff.*', '--description', 'e2e questions'));
      channel.secret = added.secret;
      await ok('navigate', `${site}/index.html`);

      // Ask through the CLI without waiting; the channel learns of it from the
      // signed handoff.created event, which carries a single-use response token.
      const ask = async (...args) => {
        const created = JSON.parse(await ok('--json', 'handoff', 'request', ...args, '--timeout-s', '60'));
        const id = created.handoff.id;
        let event;
        await until(`handoff.created for ${id}`, () => (event = channel.events.find((e) => e.type === 'handoff.created' && e.data.handoff.id === id)));
        assert.ok(event.data.respond.token && event.data.respond.url, JSON.stringify(event.data));
        return { id, created, event };
      };
      const answer = (event, body) =>
        fetch(event.data.respond.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ response_token: event.data.respond.token, channel: 'e2e-channel', ...body }),
        });
      const refused = async (event, body, why) => {
        const r = await answer(event, body);
        assert.ok(r.status >= 400 && r.status < 500, `${why}: expected a 4xx, got ${r.status} ${await r.text()}`);
      };
      const accepted = async (event, body) => {
        const r = await answer(event, body);
        assert.ok(r.ok, `answer refused: ${r.status} ${await r.text()}`);
      };
      const resolved = async (id) => {
        const h = JSON.parse(await ok('--json', 'handoff', 'show', id, '--wait-s', '20'));
        assert.equal(h.status, 'completed', JSON.stringify(h));
        return h.response;
      };

      // choice, with options that have their own ids
      const choice = await ask('--kind', 'confirmation', '--prompt', 'Which shipping speed?', '--input', 'choice', '--choice', 'std=Standard (3-5 days)', '--choice', 'exp=Express (next day)');
      assert.deepEqual(choice.event.data.handoff.choices.map((c) => c.id), ['std', 'exp']);
      await refused(choice.event, { value: 'overnight' }, 'a value that is not an option id');
      await accepted(choice.event, { value: 'exp' });
      let r = await resolved(choice.id);
      assert.equal(r.outcome, 'completed');
      assert.equal(r.value, 'exp');
      assert.equal(r.by, 'token');
      assert.equal(r.channel, 'e2e-channel');
      // First answer wins: the token is spent and the handoff is resolved.
      await refused(choice.event, { value: 'std' }, 'a second answer');
      assert.equal((await resolved(choice.id)).value, 'exp');

      // multi_choice with selection bounds
      const multi = await ask('--kind', 'other', '--prompt', 'Which reports should be attached?', '--input', 'multi-choice', '--choice', 'sales=Sales', '--choice', 'ops=Operations', '--choice', 'hr=Staffing', '--min-selections', '1', '--max-selections', '2');
      await refused(multi.event, { values: ['sales', 'ops', 'hr'] }, 'more selections than allowed');
      await refused(multi.event, { values: [] }, 'fewer selections than allowed');
      await accepted(multi.event, { values: ['sales', 'hr'] });
      r = await resolved(multi.id);
      assert.equal(r.outcome, 'completed');
      assert.deepEqual([...r.values].sort(), ['hr', 'sales']);
      assert.equal(r.value ?? null, null);
      assert.equal(r.by, 'token');

      // number with min, max and step
      const number = await ask('--kind', 'other', '--prompt', 'How many kilograms?', '--input', 'number', '--min', '1', '--max', '10', '--step', '0.5', '--unit', 'kg');
      await refused(number.event, { value: '11' }, 'above max');
      await refused(number.event, { value: '2.25' }, 'off the step');
      await refused(number.event, { value: 'two' }, 'not a number');
      await accepted(number.event, { value: '2.5' });
      r = await resolved(number.id);
      assert.equal(r.outcome, 'completed');
      assert.equal(Number(r.value), 2.5);
      assert.equal(r.by, 'token');

      // text with a pattern and a length limit
      const text = await ask('--kind', 'other', '--prompt', 'Order reference (ABC-123)?', '--input', 'text', '--pattern', '^[A-Z]{3}-[0-9]{3}$', '--max-length', '7');
      await refused(text.event, { value: 'abc-123' }, 'does not match the pattern');
      await accepted(text.event, { value: 'QRS-042' });
      r = await resolved(text.id);
      assert.equal(r.outcome, 'completed');
      assert.equal(r.value, 'QRS-042');
      assert.equal(r.by, 'token');

      // confirm, low risk, answered by the operator on behalf of a signed-in person
      const confirm = await ask('--kind', 'confirmation', '--prompt', 'Save the draft?', '--input', 'confirm', '--risk', 'low', '--confirm-label', 'Save', '--deny-label', 'Discard');
      assert.equal((await cli('handoff', 'respond', confirm.id, '--value', 'maybe')).code !== 0, true, 'confirm takes only approve or deny');
      await ok('handoff', 'respond', confirm.id, '--value', 'approve', '--answered-by', 'user:e2e-person');
      r = await resolved(confirm.id);
      assert.equal(r.outcome, 'completed');
      assert.equal(r.value, 'approve');
      assert.equal(r.by, 'user:e2e-person');

      // The channel saw each answer in a signed handoff.resolved event, typed.
      await until('handoff.resolved events', () => [choice, multi, number, text, confirm].every(({ id }) => channel.events.some((e) => e.type === 'handoff.resolved' && e.data.handoff.id === id)));
      const resolvedEvent = (id) => channel.events.find((e) => e.type === 'handoff.resolved' && e.data.handoff.id === id).data.handoff;
      assert.equal(resolvedEvent(choice.id).response.value, 'exp');
      assert.deepEqual([...resolvedEvent(multi.id).response.values].sort(), ['hr', 'sales']);
      assert.equal(resolvedEvent(confirm.id).response.by, 'user:e2e-person');
      assert.equal(channel.badSignatures, 0);
      // Browser actions resume once nothing is pending.
      await ok('text');
      await ok('webhook', 'remove', added.webhook.id);
    } finally {
      channel.close();
    }
  });

  await step('the extension reconnects after the agent restarts', async () => {
    stop(agent);
    await new Promise((r) => agent.once('exit', r));
    agent = startAgent();
    await until('browser reconnected', async () => /browser=true/.test((await cli('status')).out), 30_000);
    assert.match(await ok('navigate', `${site}/index.html`), /Hexactra Fixture Home/);
  });
  await step('sessions own their tabs in the real browser, and a session\'s end releases them (#1142)', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
      return text ? JSON.parse(text) : null;
    };
    const act = async (session, action) => {
      const op = await api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: 30_000 });
      assert.equal(op.state, 'succeeded', `${action.type}: ${op.error}`);
      return op.result;
    };
    // The extension's map, as it is stored (apps/chrome-extension/src/session-tabs.ts).
    const stored = async () =>
      (await inServiceWorker(`chrome.storage.session.get('hexactra_session_tabs').then((v) => v.hexactra_session_tabs ?? { tabs: {}, ended: {} })`));
    const ownerOf = (map, tab) => map.tabs[String(tab)]?.s;

    // Two sessions on the one browser, each with a tab of its own.
    const a = await api('POST', '/v1/sessions', { label: 'owner-a' });
    const b = await api('POST', '/v1/sessions', { label: 'owner-b' });
    const tabA = (await act(a.id, { type: 'new_tab', url: `${site}/index.html` })).tab_id;
    const tabB = (await act(b.id, { type: 'new_tab', url: `${site}/next.html` })).tab_id;
    let map = await stored();
    assert.equal(ownerOf(map, tabA), a.id);
    assert.equal(ownerOf(map, tabB), b.id);

    // B acts on A's tab: the action runs, and the tab stays A's.
    assert.match((await act(b.id, { type: 'text', selector: 'h1', tab_id: tabA })).text, /Fixture home/);
    assert.equal(ownerOf(await stored(), tabA), a.id);

    // A real click on a target=_blank link in A's tab, while B's tab is in
    // front: the new tab is A's. (Chrome names B's tab as its `openerTabId`.)
    const opened = async (how) => {
      const before = new Set((await act(a.id, { type: 'tabs' })).tabs.map((t) => t.id));
      await how();
      let id;
      await until('a new tab opens', async () => {
        id = (await act(a.id, { type: 'tabs' })).tabs.find((t) => !before.has(t.id))?.id;
        return id !== undefined;
      });
      await until('the opened tab belongs to the session whose page opened it', async () => ownerOf(await stored(), id) !== undefined, 10_000);
      return id;
    };
    await act(a.id, { type: 'evaluate', script: "document.getElementById('next').target = '_blank'; true", tab_id: tabA });
    const popup = await opened(() => act(a.id, { type: 'click', selector: '#next', tab_id: tabA }));
    assert.equal(ownerOf(await stored(), popup), a.id);
    // The same for window.open(), again from a tab that is not in front.
    await act(b.id, { type: 'activate_tab', tab_id: tabB });
    await act(a.id, {
      type: 'evaluate',
      script: "document.getElementById('counter').addEventListener('click', () => window.open('next.html')); true",
      tab_id: tabA,
    });
    const scripted = await opened(() => act(a.id, { type: 'click', selector: '#counter', tab_id: tabA }));
    map = await stored();
    assert.equal(ownerOf(map, scripted), a.id);
    assert.equal(ownerOf(map, tabB), b.id, 'the other session keeps its tab');
    const mine = (m, session) => Object.entries(m.tabs).filter(([, o]) => o.s === session).map(([id]) => Number(id)).sort((x, y) => x - y);
    assert.deepEqual(mine(map, a.id), [tabA, popup, scripted].sort((x, y) => x - y));
    assert.deepEqual(mine(map, b.id), [tabB]);
    await act(a.id, { type: 'close_tab', tab_id: scripted });

    // A closed tab keeps its session for a while (a download may still name it).
    await act(a.id, { type: 'close_tab', tab_id: popup });
    await until('the closed tab is marked closed', async () => typeof (await stored()).tabs[String(popup)]?.closedAt === 'number', 10_000);
    assert.equal(ownerOf(await stored(), popup), a.id);

    // The session ends: control plane -> agent -> `session_closed` -> extension.
    await api('DELETE', `/v1/sessions/${a.id}`);
    await until('the ended session owns nothing', async () => {
      const m = await stored();
      return !Object.values(m.tabs).some((o) => o.s === a.id) && typeof m.ended[a.id] === 'number';
    }, 20_000);
    assert.equal(ownerOf(await stored(), tabB), b.id, 'the other session is untouched');
    assert.match(logs.agent, new RegExp(`session closed.*${a.id}|${a.id}.*session closed`));

    await act(b.id, { type: 'close_tab', tab_id: tabA });
    await act(b.id, { type: 'close_tab', tab_id: tabB });
    await api('DELETE', `/v1/sessions/${b.id}`);
    await until('the second session is released too', async () => !Object.values((await stored()).tabs).some((o) => o.s === b.id), 20_000);
    // The browser is still usable by the default session.
    assert.match(await ok('navigate', `${site}/index.html`), /Hexactra Fixture Home/);
  });

  await step('downloads (#1144, #1145): an attachment link and a blob download are captured, attributed and complete; one is pulled off the node; the person\'s own download is left alone', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
      return text ? JSON.parse(text) : null;
    };
    // What each session was told began (`downloads_started` on its operations).
    const announced = new Map();
    const run = async (session, action) => {
      const op = await api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: 30_000 });
      announced.set(session, [...(announced.get(session) ?? []), ...(op.downloads_started ?? [])]);
      return op;
    };
    const act = async (session, action) => {
      const op = await run(session, action);
      assert.equal(op.state, 'succeeded', `${action.type}: ${op.error}`);
      return op.result;
    };
    const poll = (session, since) => act(session, { type: 'downloads_poll', ...(since === undefined ? {} : { since }) });
    const find = (dir) => {
      const out = [];
      for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
        if (e.isDirectory()) out.push(...find(join(dir, e.name)));
        else out.push(join(dir, e.name));
      }
      return out;
    };
    const a = await api('POST', '/v1/sessions', { label: 'downloads-a' });
    const b = await api('POST', '/v1/sessions', { label: 'downloads-b' });
    const tabA = (await act(a.id, { type: 'new_tab', url: `${site}/downloads.html` })).tab_id;
    // B's tab is on another origin (the same fixture under another host name): a page-made download on A's origin
    // then points at A alone. Tabs earlier steps left on A's origin are closed for the same reason: in a person's own
    // Chrome a tab nobody owns on that origin would make such a download the person's.
    const otherOrigin = site.replace('127.0.0.1', 'localhost');
    const tabB = (await act(b.id, { type: 'new_tab', url: `${otherOrigin}/next.html` })).tab_id;
    for (const t of (await act(a.id, { type: 'tabs' })).tabs) {
      if (t.id !== tabA && t.url.startsWith(site)) await act(b.id, { type: 'close_tab', tab_id: t.id });
    }
    // The agent told the extension which mode this is and the cap (500 MiB).
    const policy = await inServiceWorker(`chrome.storage.session.get('hexactra_downloads').then((v) => v.hexactra_downloads)`);
    assert.equal(policy.mode, 'attended');
    assert.equal(policy.maxFileBytes, 500 * 1024 * 1024);

    // 1. An attachment link, pressed with a real click in A's tab: rule `request_tab`.
    await act(a.id, { type: 'click', selector: '#attachment', tab_id: tabA });
    let report;
    // 60 s, and the last state seen on a timeout (#1367): a slow runner once missed the 30 s with nothing to go on.
    let seenA;
    await until('the attachment download is complete', async () => {
      seenA = (await poll(a.id)).downloads;
      report = seenA.find((d) => d.name === 'report.csv');
      return report?.state === 'complete';
    }, 60_000, () => seenA?.map((d) => ({ name: d.name, state: d.state, rule: d.rule, error: d.error })));
    assert.equal(report.rule, 'request_tab');
    assert.equal(report.mime, 'text/csv');
    assert.equal(report.total_bytes, DOWNLOAD_BODY.length);
    assert.equal(report.origin_domain, '127.0.0.1');
    // Routed to exactly Hexactra/<session>/<download id>/<name>, under Chrome's own download directory.
    const tail = join('Hexactra', a.id, String(report.download_id), 'report.csv');
    assert.ok(report.path.endsWith(`/${tail}`), report.path);
    assert.equal(readFileSync(report.path, 'utf8'), DOWNLOAD_BODY);
    assert.equal(report.path, join(personDownloads, tail));
    const downloadDir = personDownloads;

    // 2. A blob the page makes on a real click: no network response, rule `page_origin`.
    await act(a.id, { type: 'click', selector: '#blob', tab_id: tabA });
    let exported;
    let seenB;
    await until('the blob download is complete', async () => {
      seenB = (await poll(a.id)).downloads;
      exported = seenB.find((d) => d.name === 'export.csv');
      return exported?.state === 'complete';
    }, 60_000, () => seenB?.map((d) => ({ name: d.name, state: d.state, rule: d.rule, error: d.error })));
    assert.equal(exported.rule, 'page_origin');
    assert.equal(exported.path, join(downloadDir, 'Hexactra', a.id, String(exported.download_id), 'export.csv'));
    assert.equal(readFileSync(exported.path, 'utf8'), 'name,amount\nexport,42\n');

    // 3. The same name again lands in its own directory: nothing collides.
    await act(a.id, { type: 'click', selector: '#attachment', tab_id: tabA });
    let second;
    await until('the second report is complete', async () => {
      second = (await poll(a.id)).downloads.filter((d) => d.name === 'report.csv' && d.state === 'complete')[1];
      return Boolean(second);
    }, 30_000);
    assert.notEqual(second.download_id, report.download_id);
    assert.equal(second.path, join(downloadDir, 'Hexactra', a.id, String(second.download_id), 'report.csv'));
    assert.ok(existsSync(report.path) && existsSync(second.path));

    // 4. Each download was announced to A on one of its operations, once, with its name; B heard of none and sees none.
    assert.deepEqual((await poll(b.id)).downloads, []);
    assert.deepEqual(
      announced.get(a.id).map((d) => [d.download_id, d.name]),
      [[report.download_id, 'report.csv'], [exported.download_id, 'export.csv'], [second.download_id, 'report.csv']],
    );
    // The size is named when Chrome already knew it at that moment.
    assert.ok([undefined, DOWNLOAD_BODY.length].includes(announced.get(a.id)[0].total_bytes));
    assert.deepEqual(announced.get(b.id), []);

    // 5. `download_url` saves a file Chrome would show inline (rule `agent_started`), and its operation says so.
    const started = await run(a.id, { type: 'download_url', url: `${site}/next.html` });
    assert.equal(started.state, 'succeeded', started.error);
    let page;
    await until('the download_url download is complete', async () => {
      page = (await poll(a.id)).downloads.find((d) => d.download_id === started.result.download_id);
      return page?.state === 'complete';
    }, 30_000);
    assert.equal(page.rule, 'agent_started');
    assert.equal(page.name, 'next.html');
    assert.equal(page.path, join(downloadDir, 'Hexactra', a.id, String(page.download_id), 'next.html'));
    assert.match(readFileSync(page.path, 'utf8'), /Hexactra Fixture Next/);

    // 6. A session confined to other sites cannot use `download_url` to reach this one (it sends the profile's cookies).
    const confined = await api('POST', '/v1/sessions', { label: 'downloads-confined', allowed_domains: ['example.com'] });
    const refused = await run(confined.id, { type: 'download_url', url: `${site}/files/report.csv` });
    assert.equal(refused.state, 'failed');
    assert.match(refused.error, /^navigation_blocked: 127\.0\.0\.1 is not in this session's allowed sites/);
    assert.deepEqual((await poll(confined.id)).downloads, []);
    await api('DELETE', `/v1/sessions/${confined.id}`);

    // 7. A response that declares more than the cap is cancelled at once: `too_large`, and no partial file is left.
    await act(a.id, { type: 'click', selector: '#big', tab_id: tabA });
    let big;
    await until('the oversized download is refused', async () => {
      big = (await poll(a.id)).downloads.find((d) => d.total_bytes === 600 * 1024 * 1024);
      return big?.state === 'too_large';
    }, 30_000);
    assert.equal(big.path, undefined);
    await sleep(1_000);
    assert.deepEqual(find(downloadDir).filter((f) => /big\.bin|\.crdownload$/.test(f)), [], 'no partial file remains');
    assert.ok(!existsSync(join(downloadDir, 'Hexactra', a.id, String(big.download_id))));

    // 8. The person's own download: a tab no session owns (opened here through the test's debugging port, as a person
    // would open one). It is not routed, not reported, not erased, and stays in Chrome's own list.
    const port = readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
    const personal = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`${site}/files/report.csv`)}`, { method: 'PUT' }).then((r) => r.json());
    const own = join(downloadDir, 'report.csv');
    await until("the person's download lands in their own folder", async () => existsSync(own) && readFileSync(own, 'utf8') === DOWNLOAD_BODY, 30_000);
    const history = await inServiceWorker(`chrome.downloads.search({}).then((all) => all.map((d) => ({ id: d.id, filename: d.filename, state: d.state })))`);
    const theirs = history.find((d) => d.filename === own);
    assert.ok(theirs && theirs.state === 'complete', JSON.stringify(history));
    for (const s of [a.id, b.id]) assert.ok(!(await poll(s)).downloads.some((d) => d.download_id === theirs.id));
    const registry = await inServiceWorker(`chrome.storage.session.get('hexactra_downloads').then((v) => v.hexactra_downloads)`);
    assert.equal(registry.items[String(theirs.id)].sessionId, null);
    assert.equal(registry.items[String(theirs.id)].name, '');
    assert.equal(registry.unattributedTotal, 0, 'nothing is cancelled in the person\'s own Chrome');
    await fetch(`http://127.0.0.1:${port}/json/close/${personal.id}`).catch(() => undefined);

    // 9. The whole picture for A: four files and the refused one; nothing was cancelled as nobody's.
    const all = await poll(a.id);
    assert.deepEqual(all.downloads.map((d) => d.state).sort(), ['complete', 'complete', 'complete', 'complete', 'too_large']);
    assert.equal(all.unattributed_total, 0);
    assert.deepEqual((await poll(a.id, all.cursor)).downloads, [], 'nothing changed since the cursor');

    // 10. `download_release` (what the host agent sends after it moved the bytes, #1145): file gone, history entry gone.
    const released = await act(a.id, { type: 'download_release', download_id: report.download_id });
    assert.deepEqual(released, { download_id: report.download_id, released: true, file_removed: true });
    assert.ok(!existsSync(report.path));
    assert.ok(!(await poll(a.id)).downloads.some((d) => d.download_id === report.download_id));
    const after = await inServiceWorker(`chrome.downloads.search({}).then((all) => all.map((d) => d.id))`);
    assert.ok(!after.includes(report.download_id));
    assert.ok(after.includes(theirs.id), 'the person\'s entry is still in their list');
    // B cannot release or cancel A's download.
    const foreign = await run(b.id, { type: 'download_release', download_id: second.download_id });
    assert.equal(foreign.state, 'failed');
    assert.match(foreign.error, /^DOWNLOAD_NOT_FOUND: /);
    assert.ok(existsSync(second.path));

    // 10b. `download_pull` (#1145): the host agent streams a finished download to a transfer of the session and removes
    // it from the node. The operation carries a handle and metadata: no bytes, no path.
    const content = async (transferId) => {
      const r = await fetch(`${controlUrl}/v1/transfers/${transferId}/content`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      return Buffer.from(await r.arrayBuffer());
    };
    // Another session cannot pull it.
    const foreignPull = await run(b.id, { type: 'download_pull', download_id: second.download_id });
    assert.equal(foreignPull.state, 'failed');
    assert.match(foreignPull.error, /^DOWNLOAD_NOT_FOUND: /);
    assert.ok(existsSync(second.path));
    // An unknown one is typed too.
    assert.match((await run(a.id, { type: 'download_pull', download_id: 999_999 })).error, /^DOWNLOAD_NOT_FOUND: /);
    const pulled = await act(a.id, { type: 'download_pull', download_id: second.download_id });
    assert.deepEqual(Object.keys(pulled).sort(), ['mime_hint', 'name', 'origin_domain', 'sha256', 'size', 'transfer_id']);
    assert.equal(pulled.name, 'report.csv');
    assert.equal(pulled.size, DOWNLOAD_BODY.length);
    assert.equal(pulled.sha256, sha256(DOWNLOAD_BODY));
    assert.equal(pulled.mime_hint, 'text/csv');
    assert.equal(pulled.origin_domain, new URL(site).hostname);
    assert.ok(!JSON.stringify(pulled).includes(downloadDir), 'no node path leaves the node');
    // The transfer is complete, this session's, and holds the fixture's bytes.
    const transfer = await api('GET', `/v1/transfers/${pulled.transfer_id}`);
    assert.equal(transfer.state, 'complete');
    assert.equal(transfer.direction, 'up');
    assert.equal(transfer.session_id, a.id);
    assert.equal(sha256(await content(pulled.transfer_id)), sha256(DOWNLOAD_BODY));
    // The node let go of it: the file and its directory are gone, the session no longer lists it, and (attended mode)
    // the entry left the person's download list. The person's own download is untouched.
    assert.ok(!existsSync(second.path));
    assert.ok(!existsSync(dirname(second.path)));
    assert.ok(!(await poll(a.id)).downloads.some((d) => d.download_id === second.download_id));
    const afterPull = await inServiceWorker(`chrome.downloads.search({}).then((all) => all.map((d) => d.id))`);
    assert.ok(!afterPull.includes(second.download_id));
    assert.ok(afterPull.includes(theirs.id), 'the person\'s entry is still in their list');
    assert.equal(readFileSync(own, 'utf8'), DOWNLOAD_BODY);
    // Pulling it again finds nothing; the console deletes the transfer once it has stored the bytes.
    assert.match((await run(a.id, { type: 'download_pull', download_id: second.download_id })).error, /^DOWNLOAD_NOT_FOUND: /);
    await api('DELETE', `/v1/transfers/${pulled.transfer_id}`);

    // 11. The session ends: its remaining downloads are removed from Chrome's list and from the node; the person's stays.
    await act(a.id, { type: 'close_tab', tab_id: tabA });
    await api('DELETE', `/v1/sessions/${a.id}`);
    await until("the ended session's downloads are forgotten", async () => {
      const r = await inServiceWorker(`chrome.storage.session.get('hexactra_downloads').then((v) => v.hexactra_downloads)`);
      return !Object.values(r.items).some((e) => e.sessionId === a.id);
    }, 20_000);
    await until("the ended session's files are gone", async () => !existsSync(second.path) && !existsSync(exported.path) && !existsSync(page.path), 20_000);
    assert.equal(readFileSync(own, 'utf8'), DOWNLOAD_BODY);
    // B's tab stays open: it is the browser's last one.
    await api('DELETE', `/v1/sessions/${b.id}`);
    assert.match(await ok('navigate', `${site}/index.html`), /Hexactra Fixture Home/);
  });

  await step('launch mode: the agent starts Chromium on demand, idles it out, keeps the profile', async () => {
    // Replace the attach-mode setup with an agent that owns the browser.
    stop(agent);
    await new Promise((r) => agent.once('exit', r));
    stop(attachedChromium);
    await sleep(1_000);
    const launchProfiles = work_dir_profiles;
    const launchProfile = join(launchProfiles, 'default');
    const launchArgs = [
      'daemon', '--url', controlUrl, '--name', 'e2e-launch-host',
      '--browser', chromium,
      '--profiles-dir', launchProfiles,
      '--extension-dir', extensionDir,
      '--native-host', join(binDir, 'hexactra-native-host'),
      '--idle-shutdown-s', '4',
      '--viewer-url', 'https://viewer.example.test/vnc.html',
      '--browser-arg=--disable-gpu',
      '--browser-arg=--window-size=1280,900',
    ];
    if (process.getuid?.() === 0) launchArgs.push('--browser-arg=--no-sandbox');
    // This host enrolls with a single-use token instead of the operator token.
    const enrollment = await (
      await fetch(`${controlUrl}/v1/admin/hosts/enrollments`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'e2e-launch-host', ttl_s: 600 }),
      })
    ).json();
    assert.match(enrollment.enrollment_token, /^hxe_/);
    launchArgs.push('--enrollment-token', enrollment.enrollment_token);
    agent = start('agent', join(binDir, 'hexactra-agent'), launchArgs);
    const credFile = join(work, 'config', 'hexactra', 'host-credential.json');
    await until('host credential saved', async () => existsSync(credFile), 20_000);
    assert.equal(statSync(credFile).mode & 0o777, 0o600);
    assert.match(readFileSync(credFile, 'utf8'), /"host_token": "hxh_/);
    await until('on-demand host', async () => /on_demand=true/.test((await cli('status')).out), 30_000);
    assert.match((await cli('status')).out, /viewer=https:\/\/viewer\.example\.test/);
    const browserRunning = () =>
      spawnSync('pgrep', ['-f', `user-data-dir=${launchProfile}`]).status === 0;
    assert.equal(browserRunning(), false, 'browser should not start before it is needed');

    // First action launches the browser.
    await ok('session', 'create');
    assert.match(await ok('navigate', `${site}/persist.html`), /Hexactra Fixture Persist/);
    assert.match(await ok('text', '--selector', '#visits'), /visits: 1/);
    assert.equal(browserRunning(), true);

    // Idle shutdown closes it.
    await until('idle shutdown', async () => !browserRunning(), 30_000);

    // Next action relaunches it with the same profile: localStorage survived
    // (the count keeps going up; a restored tab may add a visit).
    assert.match(await ok('navigate', `${site}/persist.html`), /Hexactra Fixture Persist/);
    assert.ok(visits(await ok('text', '--selector', '#visits')) >= 2);

    // Handoffs point the person at the viewer.
    const id = (await ok('handoff', 'request', '--kind', 'captcha', '--prompt', 'Solve it in the viewer')).trim();
    const shown = JSON.parse(await ok('--json', 'handoff', 'show', id));
    assert.equal(shown.viewer_url, 'https://viewer.example.test/vnc.html');
    await ok('handoff', 'cancel', id);
  });
  await step('profiles: two profiles keep separate storage and share one browser slot', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const act = async (session, action) => {
      const r = await api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: 60000 });
      assert.equal(r.body.state, 'succeeded', JSON.stringify(r.body));
      return r.body.result;
    };
    // Unknown profile is refused until created explicitly.
    assert.equal((await api('POST', '/v1/sessions', { profile: 'travel' })).status, 404);
    const travel = (await api('POST', '/v1/sessions', { profile: 'travel', create_profile: true })).body;
    const work = (await api('POST', '/v1/sessions', { profile: 'work', create_profile: true })).body;
    assert.equal(travel.profile, 'travel');

    await act(travel.id, { type: 'navigate', url: `${site}/persist.html` });
    assert.match((await act(travel.id, { type: 'text', selector: '#visits' })).text, /visits: 1/);
    await act(travel.id, { type: 'navigate', url: `${site}/persist.html` });
    assert.match((await act(travel.id, { type: 'text', selector: '#visits' })).text, /visits: 2/);

    // Same site, other profile: its own storage (count starts again).
    await act(work.id, { type: 'navigate', url: `${site}/persist.html` });
    assert.match((await act(work.id, { type: 'text', selector: '#visits' })).text, /visits: 1/);

    // Capacity 1: only one profile's browser runs at a time.
    const running = (p) => spawnSync('pgrep', ['-f', `user-data-dir=${join(work_dir_profiles, p)}`]).status === 0;
    assert.equal(running('work'), true);
    assert.equal(running('travel'), false);

    // Back to travel: relaunched with its storage intact.
    await act(travel.id, { type: 'navigate', url: `${site}/persist.html` });
    assert.ok(visits((await act(travel.id, { type: 'text', selector: '#visits' })).text) >= 3);

    const host = (await api('GET', '/v1/hosts')).body.hosts.find((h) => h.name === 'e2e-launch-host');
    for (const p of ['default', 'travel', 'work']) assert.ok(host.profiles.includes(p), JSON.stringify(host));
  });
  await step('sign-in with the node\'s own keyboard and mouse (E59.13, #1321): a password typed through xdotool, debugger detached', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const act = async (session, action) => {
      const r = await api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: 90000 });
      assert.equal(r.body.state, 'succeeded', JSON.stringify(r.body));
      return r.body.result;
    };
    const PASSWORD = 'Os-typed pa$$ word!';
    const travel = (await api('POST', '/v1/sessions', { profile: 'travel' })).body;
    const tab = (await act(travel.id, { type: 'new_tab', url: `${site}/signin.html` })).tab_id;
    await act(travel.id, { type: 'activate_tab', tab_id: tab });
    // The username is ordinary text: the browser's own trusted keys, as before.
    await act(travel.id, { type: 'type', selector: '#user', text: 'owner@example.test', tab_id: tab });
    // The password: the node's keyboard (xdotool, the value on its standard input), with the extension's debugger detached.
    const typedOp = (await api('POST', `/v1/sessions/${travel.id}/actions`, { action: { type: 'type', selector: '#pw', text: PASSWORD, sensitive: true, expect_origin: site, tab_id: tab }, timeout_ms: 90000 })).body;
    assert.equal(typedOp.state, 'succeeded', JSON.stringify(typedOp));
    const typed = typedOp.result;
    assert.equal(typed.method, 'os', JSON.stringify(typed));
    assert.equal(typed.debugger, 'detached', JSON.stringify(typed));
    assert.equal(typed.os_fallback, undefined, JSON.stringify(typed));
    // The sign-in button, in the same sign-in: the node's mouse moves to it and presses it.
    const clicked = await act(travel.id, { type: 'click', selector: '#go', tab_id: tab });
    assert.equal(clicked.method, 'os', JSON.stringify(clicked));
    const page = JSON.parse((await act(travel.id, { type: 'evaluate', tab_id: tab, script: 'JSON.stringify({ keys: __keys, clicks: __clicks, submits: __submits, value: document.getElementById("pw").value, state: document.getElementById("state").textContent })' })).value);
    // The page holds exactly the password: the extension reads a value it was given to type back as [secret] (E49.3), and only the
    // exact value.
    assert.equal(page.value, '[secret]');
    assert.equal(page.state, 'signed in as owner@example.test');
    assert.ok(page.keys.length >= PASSWORD.length, JSON.stringify(page.keys));
    // Every key was a real key: trusted, with its physical key code (text typed through the debugger has none).
    assert.ok(page.keys.every((k) => k.trusted && k.code !== ''), JSON.stringify(page.keys));
    // One trusted click, after the pointer travelled there.
    assert.equal(page.clicks.length, 1, JSON.stringify(page.clicks));
    assert.ok(page.clicks[0].trusted && page.clicks[0].moves >= 2, JSON.stringify(page.clicks));
    assert.deepEqual(page.submits, [PASSWORD.length]);
    // The value is in no log of the node and in no operation the control plane reports.
    for (const [name, log] of Object.entries(logs)) assert.ok(!log.includes(PASSWORD), `${name} log holds the password`);
    const opView = await (await fetch(`${controlUrl}/v1/operations/${typedOp.id}`, { headers: { authorization: `Bearer ${token}` } })).text();
    assert.ok(!opView.includes(PASSWORD) && !JSON.stringify(typedOp).includes(PASSWORD), 'the operation holds the password');
    await api('DELETE', `/v1/sessions/${travel.id}`);
  });
  await step('agent files: each profile downloads into its own private directory (E57.9); download_pull empties it (E57.11)', async () => {
    const api = async (method, path, body) => {
      const r = await fetch(`${controlUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const act = async (session, action) => {
      const r = await api('POST', `/v1/sessions/${session}/actions`, { action, timeout_ms: 60000 });
      assert.equal(r.body.state, 'succeeded', JSON.stringify(r.body));
      return r.body.result;
    };
    const running = (p) => spawnSync('pgrep', ['-f', `user-data-dir=${join(work_dir_profiles, p)}`]).status === 0;
    const filesDir = (p) => join(work_dir_profiles, p, 'hexactra-files');
    // Upload staging is beside the profiles directory, per profile (#1174): Chrome's own file picker refuses a file from
    // inside a profile.
    const stagingDir = (p) => join(work, 'hexactra-staging', p);
    const prefs = (p) => JSON.parse(readFileSync(join(work_dir_profiles, p, 'Default', 'Preferences'), 'utf8'));
    const mode = (f) => statSync(f).mode & 0o777;

    // `work` ran and was closed (capacity 1): real Chrome rewrote its Preferences on exit and kept what the agent merged in
    // before the launch, beside its own keys.
    assert.equal(running('work'), false);
    const w = prefs('work');
    assert.equal(w.download.default_directory, join(filesDir('work'), 'downloads'));
    assert.equal(w.download.prompt_for_download, false);
    assert.equal(w.profile.default_content_setting_values.automatic_downloads, 1);
    assert.ok(Object.keys(w).length > 5, `Chrome's own keys are kept: ${Object.keys(w)}`);
    for (const p of ['default', 'travel', 'work']) {
      for (const d of ['', 'downloads', join('downloads', 'Hexactra')]) assert.equal(mode(join(filesDir(p), d)), 0o700, `${p}/${d}`);
      // The agent makes a profile's staging directory when it starts and before it stages a file (files-upload.e2e.mjs).
      if (existsSync(stagingDir(p))) assert.equal(mode(stagingDir(p)), 0o700, `staging of ${p}`);
      assert.ok(!existsSync(join(filesDir(p), 'staging')), `${p}: nothing is staged inside the profile`);
    }

    // A real download in `travel`: the file lands under that profile's own download directory, nowhere else.
    const travel = (await api('POST', '/v1/sessions', { profile: 'travel' })).body;
    // In a tab of its own: the tab this browser already shows belongs to the session of the previous step, which is
    // still alive, and a download there would be that session's (one owner per tab, #1142).
    const earlierTabs = (await act(travel.id, { type: 'tabs' })).tabs.map((t) => t.id);
    const ownTab = (await act(travel.id, { type: 'new_tab', url: `${site}/index.html` })).tab_id;
    await act(travel.id, { type: 'evaluate', tab_id: ownTab, script: `const a = document.createElement('a'); a.href = '/files/report.csv'; a.download = ''; document.body.appendChild(a); a.click(); 1` });
    const find = (dir) => {
      const out = [];
      for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
        if (e.isDirectory()) out.push(...find(join(dir, e.name)));
        else out.push(join(dir, e.name));
      }
      return out;
    };
    const landed = () => find(join(filesDir('travel'), 'downloads')).filter((f) => f.endsWith('report.csv'));
    await until('the download in the travel profile', async () => landed().length === 1, 30_000);
    assert.equal(readFileSync(landed()[0], 'utf8'), DOWNLOAD_BODY);
    // E57.10 (#1144): the extension gave it to this session (the response was seen on the session's tab) and routed
    // it to exactly Hexactra/<session>/<download id>/<name>; the operation after the click said a download began.
    let routedReport;
    let lastPoll;
    await until('the routed download is reported complete', async () => {
      lastPoll = await act(travel.id, { type: 'downloads_poll' });
      routedReport = lastPoll.downloads[0];
      return routedReport?.state === 'complete';
    }, 30_000).catch((e) => {
      throw new Error(`${e.message}: ${JSON.stringify(lastPoll)}`);
    });
    assert.equal(routedReport.rule, 'request_tab');
    assert.equal(routedReport.path, join(filesDir('travel'), 'downloads', 'Hexactra', travel.id, String(routedReport.download_id), 'report.csv'));
    assert.deepEqual(landed(), [routedReport.path]);
    // The janitor's clock: the inode change time, set by the kernel when Chrome wrote the file.
    assert.ok(Date.now() - statSync(landed()[0]).ctimeMs < 120_000);
    // Nothing in another profile, and the home directory's Downloads did not get it.
    for (const p of ['default', 'work']) assert.deepEqual(find(join(filesDir(p), 'downloads')), []);
    assert.deepEqual(find(join(env.HOME ?? work, 'Downloads')).filter((f) => f.endsWith('report.csv')), []);

    // `hexactra-agent files` reports it, with counts and sizes and no file name.
    const report = spawnSync(join(binDir, 'hexactra-agent'), ['files', '--profiles-dir', work_dir_profiles, '--files-min-free-bytes', '0'], { env, encoding: 'utf8' });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /^ok {3}files travel: downloads 1 files \d+ B, staging 0 files 0 B, .* free \(downloads .*travel\/hexactra-files\/downloads, staging .*\/hexactra-staging\/travel\)$/m);
    assert.match(report.stdout, /^ok {3}files work: downloads 0 files 0 B, /m);
    assert.doesNotMatch(report.stdout, /report\.csv/);

    // Ending the session: the fabric tells the node (#1142) and the node removes what the session staged and what it left
    // in `Hexactra/`, and nothing of another session.
    const staged = join(stagingDir('travel'), travel.id, 'upload-1');
    // What an agent older than #1174 staged inside the profile goes with the session too.
    const stagedOld = join(filesDir('travel'), 'staging', travel.id, 'upload-1');
    const left = join(filesDir('travel'), 'downloads', 'Hexactra', travel.id, '7');
    const other = join(stagingDir('travel'), '00000000-0000-4000-8000-000000000001', 'upload-1');
    for (const d of [staged, stagedOld, left, other]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'file.bin'), 'x');
    }
    // E57.10 (#1144), unattended mode: a download no session can be given is cancelled and erased. Two sessions own a
    // tab on the same page origin, so a blob one of the pages makes belongs to neither.
    // The earlier session's tabs leave this origin first, so exactly the two sessions below have it open.
    for (const id of earlierTabs) await act(travel.id, { type: 'navigate', url: 'about:blank', tab_id: id });
    const rival = (await api('POST', '/v1/sessions', { profile: 'travel' })).body;
    const tabT = (await act(travel.id, { type: 'new_tab', url: `${site}/downloads.html` })).tab_id;
    const tabR = (await act(rival.id, { type: 'new_tab', url: `${site}/next.html` })).tab_id;
    const before = (await act(travel.id, { type: 'downloads_poll' })).unattributed_total;
    // In front first: a trusted click waits for a tab that has never been shown.
    await act(travel.id, { type: 'activate_tab', tab_id: tabT });
    await act(travel.id, { type: 'click', selector: '#blob', tab_id: tabT });
    assert.equal((await act(travel.id, { type: 'text', selector: '#state', tab_id: tabT })).text, 'exported');
    let polled;
    await until('the unattributed download is counted', async () => {
      polled = await act(travel.id, { type: 'downloads_poll' });
      return polled.unattributed_total === before + 1;
    }, 30_000);
    // Reported to neither session, and nothing of it is on the node.
    assert.deepEqual(polled.downloads.map((d) => d.name), ['report.csv']);
    assert.deepEqual((await act(rival.id, { type: 'downloads_poll' })).downloads, []);
    await sleep(1_000);
    assert.deepEqual(find(join(filesDir('travel'), 'downloads')).filter((f) => /export\.csv|\.crdownload$/.test(f)), []);
    // With the other session gone the origin points at one session: the same click is now that session's download.
    await act(rival.id, { type: 'close_tab', tab_id: tabR });
    await api('DELETE', `/v1/sessions/${rival.id}`);
    let mine;
    await until('the blob download is the remaining session\'s', async () => {
      // The end of the other session reaches the browser a moment later; until then the click is still nobody's.
      await act(travel.id, { type: 'click', selector: '#blob', tab_id: tabT });
      await sleep(1_000);
      mine = (await act(travel.id, { type: 'downloads_poll' })).downloads.find((d) => d.name === 'export.csv');
      return mine !== undefined;
    }, 30_000);
    await until('it is complete', async () => {
      mine = (await act(travel.id, { type: 'downloads_poll' })).downloads.find((d) => d.download_id === mine.download_id);
      return mine.state === 'complete';
    }, 30_000);
    assert.equal(mine.rule, 'page_origin');
    assert.equal(readFileSync(mine.path, 'utf8'), 'name,amount\nexport,42\n');
    // E57.11 (#1145), unattended mode: `download_pull` moves the file to a transfer and removes it from the node.
    const content = async (transferId) => {
      const r = await fetch(`${controlUrl}/v1/transfers/${transferId}/content`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      return Buffer.from(await r.arrayBuffer());
    };
    const exportBody = 'name,amount\nexport,42\n';
    const pulled = await act(travel.id, { type: 'download_pull', download_id: mine.download_id });
    assert.equal(pulled.name, 'export.csv');
    assert.equal(pulled.size, exportBody.length);
    assert.equal(pulled.sha256, sha256(exportBody));
    assert.equal(sha256(await content(pulled.transfer_id)), sha256(exportBody));
    assert.ok(!existsSync(mine.path));
    assert.ok(!existsSync(dirname(mine.path)));
    assert.ok(!(await act(travel.id, { type: 'downloads_poll' })).downloads.some((d) => d.download_id === mine.download_id));
    // A file of several parts (20 MiB, three parts of 8 MiB): the sha256 of what reaches the store is the fixture's.
    const startedLarge = await act(travel.id, { type: 'download_url', url: `${site}/files/large.bin` });
    let large;
    await until('the large download is complete', async () => {
      large = (await act(travel.id, { type: 'downloads_poll' })).downloads.find((d) => d.download_id === startedLarge.download_id);
      return large?.state === 'complete';
    }, 60_000);
    assert.equal(statSync(large.path).size, LARGE_BODY.length);
    const pulledLarge = await act(travel.id, { type: 'download_pull', download_id: large.download_id });
    assert.equal(pulledLarge.size, LARGE_BODY.length);
    assert.equal(pulledLarge.sha256, sha256(LARGE_BODY));
    assert.equal(pulledLarge.name, 'large.bin');
    const stored = (await api('GET', `/v1/transfers/${pulledLarge.transfer_id}`)).body;
    assert.equal(stored.state, 'complete');
    assert.equal(stored.parts, 3);
    assert.equal(sha256(await content(pulledLarge.transfer_id)), sha256(LARGE_BODY));
    // Both pulled downloads are gone from the node: what is left in the session's directory is the first step's
    // report.csv (never pulled) and the file this test planted, which the session's end removes below.
    const leftOnNode = find(join(filesDir('travel'), 'downloads', 'Hexactra', travel.id));
    assert.deepEqual(leftOnNode.filter((f) => /export\.csv|large\.bin|\.crdownload$/.test(f)), []);
    assert.ok(!existsSync(dirname(large.path)));
    // The first step's report.csv is pulled too: then nothing Chrome downloaded is left on the node at all.
    const firstReport = (await act(travel.id, { type: 'downloads_poll' })).downloads.find((d) => d.name === 'report.csv');
    const pulledReport = await act(travel.id, { type: 'download_pull', download_id: firstReport.download_id });
    assert.equal(pulledReport.sha256, sha256(DOWNLOAD_BODY));
    assert.deepEqual((await act(travel.id, { type: 'downloads_poll' })).downloads, []);
    assert.deepEqual(find(join(filesDir('travel'), 'downloads')), [join(left, 'file.bin')], 'only the planted file is left');
    for (const t of [pulled, pulledLarge, pulledReport]) assert.equal((await api('DELETE', `/v1/transfers/${t.transfer_id}`)).status, 204);
    await act(travel.id, { type: 'close_tab', tab_id: tabT });

    await api('DELETE', `/v1/sessions/${travel.id}`);
    await until("the ended session's files are removed", async () => !existsSync(join(stagingDir('travel'), travel.id)) && !existsSync(join(filesDir('travel'), 'staging', travel.id)) && !existsSync(join(filesDir('travel'), 'downloads', 'Hexactra', travel.id)), 30_000);
    assert.ok(existsSync(join(other, 'file.bin')));
  });
  await step('CLI and MCP pick profiles by name', async () => {
    const list = await ok('profile', 'list');
    assert.match(list, /e2e-launch-host \(online\): .*travel.*work/);

    // --profile keeps its own current session per profile.
    await ok('--profile', 'travel', 'navigate', `${site}/persist.html`);
    const t1 = visits(await ok('--profile', 'travel', 'text', '--selector', '#visits'));
    await ok('--profile', 'work', 'navigate', `${site}/persist.html`);
    const w1 = visits(await ok('--profile', 'work', 'text', '--selector', '#visits'));
    assert.ok(t1 >= 4 && w1 >= 2 && t1 !== w1, `travel=${t1} work=${w1}`);
    assert.match(await ok('session', 'list'), /profile=travel/);

    // Unknown profiles are not created by accident.
    const typo = await cli('--profile', 'trvel', 'navigate', `${site}/persist.html`);
    assert.notEqual(typo.code, 0);
    assert.match(typo.err, /no host has a profile named "trvel"/);
    await ok('--profile', 'shop', 'session', 'create', '--create');
    await ok('--profile', 'shop', 'navigate', `${site}/persist.html`);
    // Hosts report new profiles on their next poll.
    await until('shop listed', async () => /shop/.test((await cli('profile', 'list')).out), 20_000);

    // MCP starts on HEXACTRA_PROFILE and can switch.
    const { proc, rpc, call } = mcpClient({ HEXACTRA_PROFILE: 'work' });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
    const profiles = JSON.parse((await call('browser_profiles', {})).content[0].text);
    assert.equal(profiles.current_profile, 'work');
    await call('browser_navigate', { url: `${site}/persist.html` });
    assert.ok(visits((await call('browser_text', { selector: '#visits' })).content[0].text) > w1);
    const ghost = await call('browser_use_profile', { profile: 'ghost' });
    assert.equal(ghost.isError, true);
    assert.match(ghost.content[0].text, /No host has a profile named "ghost"/);
    assert.equal((await call('browser_use_profile', { profile: 'travel' })).isError, false);
    await call('browser_navigate', { url: `${site}/persist.html` });
    assert.ok(visits((await call('browser_text', { selector: '#visits' })).content[0].text) > t1);
    proc.stdin.end();
  });
  await step('host commands manage profiles and browsers; attach hosts refuse them', async () => {
    const hosts = JSON.parse(await ok('--json', 'hosts'));
    const launch = hosts.find((h) => h.name === 'e2e-launch-host');
    const running = (p) => spawnSync('pgrep', ['-f', `user-data-dir=${join(work_dir_profiles, p)}`]).status === 0;

    await ok('profile', 'create', 'scratch', '--host', launch.id);
    assert.ok(existsSync(join(work_dir_profiles, 'scratch')));
    await ok('profile', 'restart', 'scratch', '--host', launch.id);
    assert.equal(running('scratch'), true);
    await ok('profile', 'close', 'scratch', '--host', launch.id);
    await until('scratch browser closed', async () => !running('scratch'), 20_000);

    const unconfirmed = await cli('profile', 'delete', 'scratch', '--host', launch.id);
    assert.notEqual(unconfirmed.code, 0);
    assert.match(unconfirmed.err, /pass --yes/);
    await ok('profile', 'delete', 'scratch', '--host', launch.id, '--yes');
    assert.equal(existsSync(join(work_dir_profiles, 'scratch')), false);

    // Drain: no new sessions are placed on the host until it is undrained.
    await ok('host', 'drain', launch.id);
    const drained = await cli('--profile', 'scratch2', 'session', 'create', '--create', '--host', launch.id);
    assert.notEqual(drained.code, 0);
    assert.match(drained.err, /draining/);
    await ok('host', 'undrain', launch.id);
    assert.match(await ok('host', 'commands', launch.id), /delete_profile\tscratch\tSucceeded/);

    // An attach-mode agent (no browser needed) refuses profile and browser commands.
    const attachAgent = start(
      'attach-agent',
      join(binDir, 'hexactra-agent'),
      ['daemon', '--url', controlUrl, '--name', 'e2e-attach-only'],
      { HEXACTRA_BRIDGE_SOCKET: join(work, 'run', 'attach-only.sock'), XDG_CONFIG_HOME: join(work, 'config-attach-only') },
    );
    const attachOnly = async () => JSON.parse(await ok('--json', 'hosts')).find((h) => h.name === 'e2e-attach-only' && h.online);
    await until('attach-only agent online', async () => Boolean(await attachOnly()), 20_000);
    const refused = await cli('profile', 'close', 'default', '--host', (await attachOnly()).id);
    assert.notEqual(refused.code, 0);
    assert.match(refused.err, /attaches to a Chrome you run yourself/);
    stop(attachAgent);
  });
  await step('hexactra-fabric admin mints and revokes service tokens and enrollments', async () => {
    const token = (await ok('admin', 'service-token-create', 'e2e-console')).trim();
    assert.match(token, /^hxs_/);
    const listed = JSON.parse(await ok('--json', 'admin', 'service-token-list')).service_tokens;
    const mine = listed.find((t) => t.name === 'e2e-console');
    assert.ok(mine, JSON.stringify(listed));
    assert.ok(!JSON.stringify(listed).includes(token), 'list must never include the token');
    // The new token works for client routes.
    assert.equal((await fetch(`${controlUrl}/v1/hosts`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    await ok('admin', 'service-token-revoke', mine.id);
    assert.equal((await fetch(`${controlUrl}/v1/hosts`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
    const enroll = await ok('admin', 'enroll', '--name', 'e2e-later');
    assert.match(enroll, /^hexactra-agent daemon --url http:\/\/127\.0\.0\.1:\d+ --enrollment-token hxe_\S+ --name 'e2e-later'/);
  });
  await step('one OTLP trace spans the control plane and the agent', async () => {
    const traceId = crypto.randomBytes(16).toString('hex');
    const traceparent = `00-${traceId}-${crypto.randomBytes(8).toString('hex')}-01`;
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', traceparent };
    const s = await (await fetch(`${controlUrl}/v1/sessions`, { method: 'POST', headers, body: '{}' })).json();
    const op = await (
      await fetch(`${controlUrl}/v1/sessions/${s.id}/actions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: { type: 'navigate', url: `${site}/persist.html` }, timeout_ms: 60000 }),
      })
    ).json();
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    await until(
      'spans from both services in one trace',
      async () => {
        const svcs = new Set(otlp.spans.filter((x) => x.traceId === traceId).map((x) => x.svc));
        return svcs.has('hexactra-control') && svcs.has('hexactra-agent');
      },
      20_000,
    );
    const names = otlp.spans.filter((x) => x.traceId === traceId).map((x) => x.name);
    assert.ok(names.includes('POST /v1/sessions/{id}/actions'), names.join(', '));
    assert.ok(names.includes('execute navigate'), names.join(', '));
    // Content-free: action URLs never reach telemetry.
    assert.ok(!otlp.raw.some((b) => b.includes('persist.html')), 'an action URL leaked into telemetry');
    await until('metrics exported', async () => otlp.raw.some((b) => b.includes('hexactra.operations')), 20_000);
  });
} catch (e) {
  failed = true;
  console.error(`\nFAILED: ${e.stack ?? e}`);
  for (const [name, log] of Object.entries(logs)) {
    console.error(`\n----- ${name} log (tail) -----\n${log.split('\n').slice(-40).join('\n')}`);
  }
} finally {
  for (const c of children.reverse()) stop(c);
  fixture.close();
  collector.close();
  await sleep(500);
  if (!keep) rmSync(work, { recursive: true, force: true });
}

console.log(`\n${results.length} steps passed${failed ? ', then a step failed' : ''}`);
process.exit(failed ? 1 : 0);
