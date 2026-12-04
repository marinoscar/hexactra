// What the agent-files e2e tests share (E57.13, #1147): the real stack on real, headful Chromium, and the few calls a
// test makes against it.
//
//   test -> hexactra-control -> hexactra-agent -> native host -> Hexactra extension in Chromium -> the fixture site
//
// `createHarness()` starts nothing by itself. A test starts the control plane, then one node or both kinds:
//   - `startUnattendedNode()`: the agent launches Chromium on profiles it owns (launch mode);
//   - `startAttendedNode()`: the test starts a Chromium that stands for a person's own Chrome, and the agent attaches.
//
// Never headless: the Chromium here always has a window, on the display the test runs under (`xvfb-run -a` in CI).
//
// Requirements: built binaries in target/debug (or HEXACTRA_BIN_DIR), the built extension in
// apps/chrome-extension/dist, a Chromium that honours --load-extension in CHROMIUM_PATH, a display, LC_ALL=C.UTF-8.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createFilesFixture } from '../remote-fixture/files/fixture.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until `fn` answers true. */
export async function until(what, fn, timeoutMs = 30_000, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

/**
 * Every regular file under `dir`. A directory that goes away while it is read (the node removes a session's staging and
 * download directories when the session ends, at any moment) is read as empty: the walk never throws ENOENT for a
 * directory it listed a moment before (the flake of #1189, fixed in #1151). `readdir` is for the walk's own test.
 */
export function find(dir, readdir = readdirSync) {
  let entries;
  try {
    entries = readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return [];
    throw e;
  }
  return entries.flatMap((e) => (e.isDirectory() ? find(join(dir, e.name), readdir) : [join(dir, e.name)]));
}

/** A process's resident memory now and at its peak, in bytes (Linux). */
export function memoryOf(pid) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(status)?.[1] ?? 0) * 1024;
  return { rss: kb('VmRSS'), peak: kb('VmHWM') };
}

const DOWNLOAD_TERMINAL = new Set(['complete', 'interrupted', 'blocked_dangerous', 'too_large', 'cancelled']);

/**
 * `handlers`: more request handlers for the site, tried after the download fixture's (each answers `true` when it took
 * the request), e.g. the upload sink of `remote-fixture/files/uploads.mjs`.
 */
export async function createHarness({ prefix = 'hexactra-files-e2e-', handlers = [] } = {}) {
  const binDir = process.env.HEXACTRA_BIN_DIR ?? join(root, 'target', 'debug');
  const extensionDir = join(root, 'apps', 'chrome-extension', 'dist');
  const chromium = process.env.CHROMIUM_PATH;
  const keep = process.env.HEXACTRA_E2E_KEEP === '1';
  for (const b of ['hexactra-control', 'hexactra-agent', 'hexactra-native-host']) {
    if (!existsSync(join(binDir, b))) throw new Error(`missing binary ${join(binDir, b)}; run cargo build first`);
  }
  if (!existsSync(join(extensionDir, 'manifest.json'))) throw new Error('extension not built; run pnpm build');
  if (!chromium || !existsSync(chromium)) throw new Error('set CHROMIUM_PATH to a Chromium binary');

  const work = mkdtempSync(join(tmpdir(), prefix));
  const token = 'e2e-token-' + crypto.randomBytes(12).toString('hex');
  const env = {
    ...process.env,
    HEXACTRA_API_TOKEN: token,
    HEXACTRA_BRIDGE_SOCKET: join(work, 'run', 'bridge.sock'),
    XDG_CONFIG_HOME: join(work, 'config'),
    // The control plane keeps its state and its transfer spool here, not in the developer's own.
    XDG_DATA_HOME: join(work, 'data'),
    XDG_CACHE_HOME: join(work, 'cache'),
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
  async function stop(child) {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => (child.exitCode === null ? child.once('exit', r) : r()));
  }

  // --- the website ---------------------------------------------------------------------------------------------------
  const fixture = createFilesFixture();
  const server = createServer((req, res) => {
    if (!fixture.handle(req, res) && !handlers.some((handler) => handler(req, res))) res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>404</h1>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  /** The site, and the same server under another host name: another origin and another site for Chrome. */
  const site = `http://127.0.0.1:${port}`;
  const siteOther = `http://localhost:${port}`;

  // --- the control plane's API ---------------------------------------------------------------------------------------
  const controlPort = 20000 + Math.floor(Math.random() * 20000);
  const controlUrl = `http://127.0.0.1:${controlPort}`;
  const auth = { authorization: `Bearer ${token}` };
  /** One call of the control plane's API. A `Buffer` body is sent as bytes (a part of a transfer), anything else as JSON. */
  async function api(method, path, body) {
    const init = { method, headers: { ...auth } };
    if (Buffer.isBuffer(body)) {
      init.body = body;
      init.headers['content-type'] = 'application/octet-stream';
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['content-type'] = 'application/json';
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
  /** What each session was told began (`downloads_started` on its operations), in order. */
  const announced = new Map();
  /** Every answer to an action, as text: a test checks that no node path and no bytes are in one. */
  const answers = [];
  /** Run an action; the operation, whatever its state. */
  async function run(sessionId, action, timeoutMs = 60_000) {
    const r = await api('POST', `/v1/sessions/${sessionId}/actions`, { action, timeout_ms: timeoutMs });
    assert.equal(r.status, 200, r.text);
    answers.push(r.text);
    if (r.body.downloads_started?.length) announced.set(sessionId, [...(announced.get(sessionId) ?? []), ...r.body.downloads_started]);
    return r.body;
  }
  /** Run an action that must succeed; its result. */
  async function act(sessionId, action, timeoutMs = 60_000) {
    const op = await run(sessionId, action, timeoutMs);
    assert.equal(op.state, 'succeeded', `${action.type}: ${JSON.stringify(op)}`);
    return op.result;
  }
  async function evaluate(sessionId, script, tabId) {
    return (await act(sessionId, { type: 'evaluate', script, await_promise: true, ...(tabId === undefined ? {} : { tab_id: tabId }) })).value;
  }
  async function startControl() {
    start('control', join(binDir, 'hexactra-control'), ['serve', '--bind', `127.0.0.1:${controlPort}`, '--public-url', controlUrl]);
    await until('control plane', () => fetch(`${controlUrl}/v1/health`).then((r) => r.ok).catch(() => false));
    return children.at(-1);
  }
  async function hostNamed(name, needBrowser) {
    let host;
    await until(`the node ${name}`, async () => {
      host = (await api('GET', '/v1/hosts')).body?.hosts?.find((h) => h.name === name && h.online && (!needBrowser || h.browser_connected));
      return !!host;
    }, 60_000);
    return host;
  }
  async function session(body) {
    const s = await api('POST', '/v1/sessions', body);
    assert.ok(s.status === 200 || s.status === 201, s.text);
    return s.body.id;
  }
  async function endSession(id) {
    assert.equal((await api('DELETE', `/v1/sessions/${id}`)).status, 200);
  }

  /**
   * What each node's agent has of its own, so that several nodes live in one test: its bridge socket directory (a node in
   * launch mode makes one socket per profile beside it) and its configuration directory (the agent keeps its host id
   * there: two agents sharing it register as one host).
   */
  const nodeEnv = (name) => ({ HEXACTRA_BRIDGE_SOCKET: join(work, 'run', name, 'bridge.sock'), XDG_CONFIG_HOME: join(work, name, 'config') });

  // --- an unattended node: the agent launches Chromium on profiles it owns --------------------------------------------
  /**
   * `extraEnv`: more environment for the agent (and so for the Chromium it starts), e.g. a locale. `browserArgs`: more
   * Chromium arguments (e.g. a device scale factor); never a headless one (the agent refuses it).
   */
  async function startUnattendedNode({ name = 'files-e2e-node', maxBrowsers = 1, extraEnv = {}, browserArgs = [] } = {}) {
    // Each node has a directory of its own: a node stages uploads beside its profiles directory (#1174), and two nodes
    // whose profiles directories shared a parent would share (and sweep) one staging directory.
    const profiles = join(work, name, 'profiles');
    const args = [
      'daemon', '--url', controlUrl, '--name', name,
      '--browser', chromium,
      '--profiles-dir', profiles,
      '--extension-dir', extensionDir,
      '--native-host', join(binDir, 'hexactra-native-host'),
      '--max-browsers', String(maxBrowsers),
      // The test's own disk may be nearly full; the floor is tested in Rust.
      '--files-min-free-bytes', '1048576',
      '--browser-arg=--disable-gpu',
      '--browser-arg=--window-size=1280,1000',
      ...browserArgs.map((a) => `--browser-arg=${a}`),
    ];
    if (process.getuid?.() === 0) args.push('--browser-arg=--no-sandbox');
    const agent = start(`agent-${name}`, join(binDir, 'hexactra-agent'), args, { ...nodeEnv(name), ...extraEnv });
    const host = await hostNamed(name, false);
    return {
      name,
      host,
      agent,
      profiles,
      /** Chrome's download directory of a profile, and the directory routed downloads are written under. */
      downloadsDir: (profile = 'default') => join(profiles, profile, 'hexactra-files', 'downloads'),
      /** Where a profile's uploads are staged: beside the profiles directory (#1174). */
      stagingDir: (profile = 'default') => join(profiles, '..', 'hexactra-staging', profile),
      session: (body = {}) => session({ host_id: host.id, profile: 'default', ...body }),
      stop: () => stop(agent),
    };
  }

  // --- an attended node: a Chromium the test starts (a person's own Chrome), and an agent attached to it ---------------
  // `askWhereToSave`: the person switched on "Ask where to save each file" (their setting; every download then waits
  // behind Chrome's native Save dialog).
  async function startAttendedNode({ name = 'files-e2e-attended', askWhereToSave = false } = {}) {
    const userDataDir = join(work, `chrome-${name}`);
    // The person's own download directory: their setting, written before the first start. The agent never writes a
    // preference in this mode; it is told the directory.
    const personDownloads = join(work, `person-downloads-${name}`);
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: personDownloads, prompt_for_download: askWhereToSave } }));
    const socket = { HEXACTRA_BRIDGE_SOCKET: nodeEnv(name).HEXACTRA_BRIDGE_SOCKET };
    const agent = start(`agent-${name}`, join(binDir, 'hexactra-agent'), ['daemon', '--url', controlUrl, '--name', name, '--files-min-free-bytes', '1048576'], { ...nodeEnv(name), HEXACTRA_DOWNLOADS_DIR: personDownloads });
    const install = spawnSync('bash', [join(root, 'scripts', 'install-native-host.sh'), '--binary', join(binDir, 'hexactra-native-host'), '--user-data-dir', userDataDir, '--allow-root'], { env: { ...env, ...socket }, encoding: 'utf8' });
    assert.equal(install.status, 0, install.stderr);
    const chromeArgs = [
      `--user-data-dir=${userDataDir}`, `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,1000',
      // Only the test reads it: to act as the person, and to look at the extension's own state. No Hexactra client
      // ever talks to a debugging port.
      '--remote-debugging-port=0',
    ];
    if (process.getuid?.() === 0) chromeArgs.push('--no-sandbox');
    let chrome = start(`chromium-${name}`, chromium, [...chromeArgs, 'about:blank'], socket);
    const host = await hostNamed(name, true);
    const debugPort = () => readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
    async function evaluateIn(target, expression) {
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      try {
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', () => reject(new Error('cannot reach the target')), { once: true });
        });
        const answer = new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('the target did not answer')), 10_000);
          ws.addEventListener('message', (m) => {
            const msg = JSON.parse(m.data);
            if (msg.id === 1) {
              clearTimeout(t);
              resolve(msg);
            }
          });
        });
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
        const msg = await answer;
        assert.ok(!msg.error && !msg.result.exceptionDetails, JSON.stringify(msg));
        return msg.result.result.value;
      } finally {
        ws.close();
      }
    }
    /** Evaluate in the Hexactra extension's service worker (test only). */
    async function inServiceWorker(expression) {
      const targets = await fetch(`http://127.0.0.1:${debugPort()}/json/list`).then((r) => r.json());
      // Chromium runs service workers of its own built-in extensions too.
      for (const t of targets) {
        if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
        const manifestName = await evaluateIn(t, 'chrome.runtime.getManifest().name').catch(() => undefined);
        if (manifestName === 'Hexactra AI') return evaluateIn(t, expression);
      }
      assert.fail(`no Hexactra service worker among ${targets.map((t) => `${t.type} ${t.url}`).join(', ')}`);
    }
    /** The person opens a tab of their own: no session owns it. */
    async function personOpens(url) {
      const tab = await fetch(`http://127.0.0.1:${debugPort()}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
      return { ...tab, evaluate: (expression) => evaluateIn(tab, expression) };
    }
    const node = {
      name,
      host,
      agent,
      chrome,
      userDataDir,
      personDownloads,
      inServiceWorker,
      personOpens,
      downloadsDir: () => personDownloads,
      /** Where this node stages uploads: the person's state directory (#1174). */
      stagingDir: () => join(env.XDG_STATE_HOME, 'hexactra', 'staging'),
      session: (body = {}) => session({ host_id: host.id, ...body }),
      /**
       * The person quits Chrome, `between()` runs (it may edit the profile's preference files, as a setting changed while
       * Chrome was closed), and the person starts it again; resolves once the extension is connected again.
       */
      restartChrome: async (between = () => {}) => {
        await stop(chrome);
        await until('the node to see the browser go', async () => !(await api('GET', '/v1/hosts')).body?.hosts?.find((h) => h.id === host.id)?.browser_connected, 30_000);
        await between();
        chrome = start(`chromium-${name}-again`, chromium, [...chromeArgs, 'about:blank'], socket);
        node.chrome = chrome;
        await hostNamed(name, true);
      },
      stop: async () => {
        await stop(chrome);
        await stop(agent);
      },
    };
    return node;
  }

  // --- downloads -----------------------------------------------------------------------------------------------------
  const poll = (sessionId, since) => act(sessionId, { type: 'downloads_poll', ...(since === undefined ? {} : { since }) });
  /** The download ids a test already took, per session. */
  const taken = new Map();
  /**
   * The session's next `count` downloads that `match` (a name, or a function of the download), once each has ended
   * (or, with `ended: false`, as soon as it is reported). A download is handed out once.
   */
  async function nextDownloads(sessionId, match, { count = 1, timeoutMs = 30_000, ended = true } = {}) {
    const fn = typeof match === 'function' ? match : (d) => d.name === match;
    const mine = taken.get(sessionId) ?? taken.set(sessionId, new Set()).get(sessionId);
    let found = [];
    let last;
    try {
      await until(`${count} download(s) of ${typeof match === 'string' ? match : 'the kind asked'}`, async () => {
        last = await poll(sessionId);
        found = last.downloads.filter((d) => !mine.has(d.download_id) && fn(d) && (!ended || DOWNLOAD_TERMINAL.has(d.state)));
        return found.length >= count;
      }, timeoutMs);
    } catch (e) {
      throw new Error(`${e.message}; the session's downloads: ${JSON.stringify(last?.downloads.map((d) => [d.download_id, d.name, d.state, d.reason, d.error]))}`);
    }
    found = found.slice(0, count);
    for (const d of found) mine.add(d.download_id);
    return found;
  }
  const nextDownload = async (sessionId, match, opts) => (await nextDownloads(sessionId, match, { ...opts, count: 1 }))[0];

  /** The size and sha256 of a complete transfer's content, read as a stream (never held in memory). */
  async function transferContent(transferId) {
    const r = await fetch(`${controlUrl}/v1/transfers/${transferId}/content`, { headers: auth });
    assert.equal(r.status, 200);
    const hash = crypto.createHash('sha256');
    let size = 0;
    let head = Buffer.alloc(0);
    for await (const chunk of r.body) {
      hash.update(chunk);
      if (head.length < 4096) head = Buffer.concat([head, chunk]).subarray(0, 4096);
      size += chunk.length;
    }
    return { size, sha256: hash.digest('hex'), head };
  }
  /**
   * Move a finished download off the node (`download_pull`), read what reached the transfer store, and delete the
   * transfer, as the console does. Answers the pull's result with `content: { size, sha256, head }`.
   */
  async function pull(sessionId, download, timeoutMs = 120_000) {
    const pulled = await act(sessionId, { type: 'download_pull', download_id: download.download_id }, timeoutMs);
    const transfer = (await api('GET', `/v1/transfers/${pulled.transfer_id}`)).body;
    assert.equal(transfer.state, 'complete');
    assert.equal(transfer.direction, 'up');
    assert.equal(transfer.session_id, sessionId);
    const content = await transferContent(pulled.transfer_id);
    assert.equal((await api('DELETE', `/v1/transfers/${pulled.transfer_id}`)).status, 204);
    return { ...pulled, content };
  }
  /**
   * "Stored": the download is complete, its file is on the node under `Hexactra/<session>/<download id>/`, and what
   * `download_pull` put in the transfer store has the size and sha256 the site sent. Afterwards nothing of it is left
   * on the node. `expected`: `{ size, sha256 }` from the fixture.
   */
  async function assertStored(sessionId, download, expected, { downloadsDir, timeoutMs } = {}) {
    assert.equal(download.state, 'complete', JSON.stringify(download));
    if (downloadsDir) {
      assert.equal(download.path, join(downloadsDir, 'Hexactra', sessionId, String(download.download_id), download.name));
      assert.ok(existsSync(download.path));
    }
    const pulled = await pull(sessionId, download, timeoutMs);
    assert.equal(pulled.name, download.name);
    assert.equal(pulled.size, expected.size, `${download.name}: size`);
    assert.equal(pulled.sha256, expected.sha256, `${download.name}: the sha256 the node computed`);
    assert.equal(pulled.content.size, expected.size, `${download.name}: stored size`);
    assert.equal(pulled.content.sha256, expected.sha256, `${download.name}: the sha256 of what was stored`);
    assert.ok(!existsSync(download.path), `${download.name} is still on the node`);
    assert.ok(!existsSync(dirname(download.path)));
    return pulled;
  }
  /** Every file in the control plane's transfer spool: what was sent to storage and not yet deleted. */
  const spooled = () => find(join(work, 'data')).filter((f) => f.endsWith('.transfer'));
  /** "Nothing stored": a download that did not complete cannot be pulled, and the answer says in which state it is. */
  async function assertNotStored(sessionId, download) {
    const op = await run(sessionId, { type: 'download_pull', download_id: download.download_id });
    assert.equal(op.state, 'failed', JSON.stringify(op));
    assert.match(op.error, new RegExp(`^DOWNLOAD_NOT_COMPLETE: .*\\(state: ${download.state}\\)`));
    assert.deepEqual(spooled(), [], 'bytes were sent to the transfer store for a download that did not complete');
  }

  // --- uploads (#1151) -----------------------------------------------------------------------------------------------
  const PART = 8 * 1024 * 1024;
  /**
   * A complete `down` transfer of a session holding `source`: what the console's upload port does before `upload_file`
   * (#1150). `source` is a Buffer, or `{ size, sha256, parts }` where `parts()` yields Buffers (a large file is never held
   * whole). Answers the transfer id.
   */
  async function transfer(sessionId, source) {
    const size = Buffer.isBuffer(source) ? source.length : source.size;
    const hash = Buffer.isBuffer(source) ? crypto.createHash('sha256').update(source).digest('hex') : source.sha256;
    const t = await api('POST', `/v1/sessions/${sessionId}/transfers`, { direction: 'down', size, sha256: hash });
    assert.ok(t.status === 200 || t.status === 201, t.text);
    const id = t.body.transfer_id;
    async function* parts() {
      if (Buffer.isBuffer(source)) {
        for (let at = 0; at < source.length; at += PART) yield source.subarray(at, at + PART);
      } else yield* source.parts();
    }
    // Re-cut into the transfer's part size, one part in memory at a time.
    let n = 0;
    let held = [];
    let have = 0;
    const put = async () => {
      const p = await api('PUT', `/v1/transfers/${id}/parts/${n++}`, Buffer.concat(held, have));
      assert.equal(p.status, 200, p.text);
      held = [];
      have = 0;
    };
    for await (let chunk of parts()) {
      while (have + chunk.length >= PART) {
        held.push(chunk.subarray(0, PART - have));
        chunk = chunk.subarray(PART - have);
        have = PART;
        await put();
      }
      if (chunk.length) {
        held.push(chunk);
        have += chunk.length;
      }
    }
    if (have) await put();
    const c = await api('POST', `/v1/transfers/${id}/complete`, {});
    assert.equal(c.status, 200, c.text);
    assert.equal(c.body.state, 'complete');
    return id;
  }
  /** One file of an `upload_file` action, staged as a transfer of the session. */
  async function fileRef(sessionId, name, source) {
    const size = Buffer.isBuffer(source) ? source.length : source.size;
    const hash = Buffer.isBuffer(source) ? crypto.createHash('sha256').update(source).digest('hex') : source.sha256;
    return { transfer_id: await transfer(sessionId, source), name, size, sha256: hash };
  }
  /**
   * `upload_file`: the operation, whatever its state. `files` are `[name, Buffer | source]` pairs or ready file refs. The
   * transfers this call made are deleted once the action settled, as the console does (the node copied the bytes).
   */
  async function upload(sessionId, target, files, timeoutMs = 60_000) {
    const refs = [];
    const made = [];
    for (const f of files) {
      const ref = Array.isArray(f) ? await fileRef(sessionId, f[0], f[1]) : f;
      if (Array.isArray(f)) made.push(ref.transfer_id);
      refs.push(ref);
    }
    try {
      return await run(sessionId, { type: 'upload_file', target, files: refs }, timeoutMs);
    } finally {
      for (const id of made) await api('DELETE', `/v1/transfers/${id}`);
    }
  }

  // --- rows and the end ----------------------------------------------------------------------------------------------
  /** One line per row: `{ row, name, result: 'ok' | 'FAILED' | 'not verified here', note, ms }`. */
  const rows = [];
  let failed = false;
  /** Run one row of a matrix. A failing row is reported and the next one still runs. `fn` may return a note. */
  async function row(id, name, fn) {
    const t = Date.now();
    try {
      const note = await fn();
      rows.push({ row: id, name, result: 'ok', note: typeof note === 'string' ? note : '', ms: Date.now() - t });
      console.log(`ok     ${id}  ${name} (${Date.now() - t} ms)${typeof note === 'string' ? `\n         ${note}` : ''}`);
    } catch (e) {
      failed = true;
      rows.push({ row: id, name, result: 'FAILED', note: String(e.message ?? e).split('\n')[0], ms: Date.now() - t });
      console.error(`FAILED ${id}  ${name} (${Date.now() - t} ms)\n${e.stack ?? e}`);
    }
  }
  /** Record a row this machine cannot produce. It is never counted as passed. */
  function notVerified(id, name, reason) {
    rows.push({ row: id, name, result: 'not verified here', note: reason, ms: 0 });
    console.log(`n/v    ${id}  ${name}\n         not verified here: ${reason}`);
  }
  function fail(e) {
    failed = true;
    console.error(`\nFAILED: ${e.stack ?? e}`);
  }
  /** Stop everything, print the rows, and answer the exit code. */
  async function finish() {
    if (failed) {
      for (const [name, log] of Object.entries(logs)) console.error(`\n----- ${name} log (tail) -----\n${log.split('\n').slice(-40).join('\n')}`);
    }
    for (const c of [...children].reverse()) if (c.exitCode === null) c.kill('SIGTERM');
    server.close();
    server.closeAllConnections?.();
    await sleep(1500);
    if (!keep) rmSync(work, { recursive: true, force: true });
    const count = (r) => rows.filter((x) => x.result === r).length;
    console.log(`\n| Row | Case | Result | Note |\n|---|---|---|---|`);
    for (const r of rows) console.log(`| ${r.row} | ${r.name} | ${r.result} | ${r.note.replaceAll('|', '/')} |`);
    console.log(`\n${count('ok')} rows passed, ${count('FAILED')} failed, ${count('not verified here')} not verified here`);
    return failed ? 1 : 0;
  }

  return {
    root, work, env, logs, start, stop, binDir, extensionDir, chromium,
    fixture, site, siteOther, port,
    controlUrl, token, api, run, act, evaluate, announced, answers,
    startControl, startUnattendedNode, startAttendedNode, session, endSession,
    poll, nextDownloads, nextDownload, transferContent, pull, assertStored, assertNotStored, spooled,
    transfer, fileRef, upload,
    rows, row, notVerified, fail, finish,
    get failed() {
      return failed;
    },
  };
}
