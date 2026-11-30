#!/usr/bin/env node
// The upload matrix (E57.17, #1151): every way a website takes a file, on real, headful Chromium.
//
//   test -> hexactra-control (transfer store) -> hexactra-agent (stages the file) -> native host -> Hexactra extension
//     -> the fixture page's own way of taking a file -> the fixture site's server, which records what it received
//
// Each row puts files on the page `tests/e2e/remote-fixture/files/upload-matrix.html` with the fabric's `upload_file`
// (#1149), exactly as the console's upload port does (#1150): a complete `down` transfer per file, the action, then the
// transfer deleted. The site's server (`remote-fixture/files/uploads.mjs`) reads multipart, JSON and sliced bodies as
// streams and records the name, size and sha256 of each file, so a row compares what the site got with what was sent and
// never with what the node said.
//
// The console's own `upload_file` tool on this stack (rows 9, 20, 21 and the tool row) is a jest file of the console API,
// `console/apps/api/test/real-chrome/upload-tool.real-chrome.ts`, which this script runs against the same control plane
// and node with `HEXACTRA_E2E_CONSOLE=1` (CI sets it). Without it a local run records those rows as "not verified here".
//
// Never headless. Requirements as tests/e2e/files-download.e2e.mjs, plus `xdotool` for the native file dialog rows.
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-upload-matrix.e2e.mjs
//   HEXACTRA_E2E_ROWS=3,11 runs some rows (refused when CI is set); HEXACTRA_E2E_KEEP=1 keeps the work directory.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHarness, until, sleep, find, memoryOf } from './lib/files-harness.mjs';
import { createUploadSink } from './remote-fixture/files/uploads.mjs';
import { MIB, NODE_MAX_FILE_BYTES, PNG_BODY, bytesOf, sha256 } from './remote-fixture/files/fixture.mjs';

const only = process.env.HEXACTRA_E2E_ROWS ? new Set(process.env.HEXACTRA_E2E_ROWS.split(',').map((s) => s.trim())) : null;
if (only && process.env.CI) throw new Error('HEXACTRA_E2E_ROWS is for local runs: CI runs every row');
const inCi = !!process.env.CI;
const haveXdotool = spawnSync('xdotool', ['version']).status === 0;
/** How much the node agent's and the control plane's peak memory may grow while 500 MiB pass through them. */
const FLAT_MEMORY_BYTES = 64 * MIB;

const sink = createUploadSink();
const h = await createHarness({ prefix: 'hexactra-upload-matrix-', handlers: [sink.handle] });
const row = (id, name, fn) => (only && !only.has(String(id).replace(/[a-z]$/, '')) && !only.has(String(id)) ? undefined : h.row(id, name, fn));
const wants = (id) => !only || only.has(String(id));
/** A row that needs the native file dialog: without xdotool it cannot run here (CI always has it). */
const needsXdotool = (id, name) => {
  if (haveXdotool) return false;
  if (inCi) return false; // the row runs and fails: CI must never skip it
  h.notVerified(id, name, 'xdotool is not installed on this machine: the native file dialog cannot be driven');
  return true;
};
const page = (site, who = '') => `${site}/files/upload-matrix.html${who ? `?who=${who}` : ''}`;
const nothingFor = async (which, ms = 800) => {
  await sleep(ms);
  assert.deepEqual(sink.requests.filter((r) => r.case === which), [], `the site was sent something for ${which}`);
};
const one = (got, bytes, name) => {
  assert.equal(got.name, name);
  assert.equal(got.size, bytes.length, `${name}: size`);
  assert.equal(got.sha256, sha256(bytes), `${name}: sha256`);
};

/** A file of `size` bytes, made a MiB at a time and never held whole: `{ size, sha256, parts }`. */
function streamed(seed, size) {
  const block = bytesOf(seed, MIB);
  const at = (i, n) => {
    const b = Buffer.from(block.subarray(0, n));
    if (n >= 8) b.writeBigUInt64LE(BigInt(i), 0);
    return b;
  };
  const hash = crypto.createHash('sha256');
  for (let i = 0, done = 0; done < size; i++) {
    const n = Math.min(MIB, size - done);
    hash.update(at(i, n));
    done += n;
  }
  return {
    size,
    sha256: hash.digest('hex'),
    async *parts() {
      for (let i = 0, done = 0; done < size; i++) {
        const n = Math.min(MIB, size - done);
        yield at(i, n);
        done += n;
      }
    },
  };
}

try {
  const control = await h.startControl();
  const node = await h.startUnattendedNode({ name: 'upload-matrix-node' });
  const staging = node.stagingDir();

  /** A session's tab with the matrix page loaded, brought to the front. */
  const tabs = new Map();
  async function open(s, site = h.site, who = '') {
    sink.clear();
    // A session's first page is a tab of its own (an action names its tab; without one it runs on the browser's active tab).
    if (tabs.has(s)) await h.act(s, { type: 'navigate', url: page(site, who), tab_id: tabs.get(s) });
    else tabs.set(s, (await h.act(s, { type: 'new_tab', url: page(site, who) })).tab_id);
    await h.act(s, { type: 'activate_tab', tab_id: tabs.get(s) });
    await until('the matrix page and its frames', async () => (await h.evaluate(s, `document.readyState === 'complete' && !!document.getElementById('frame6').contentDocument?.getElementById('framed')`, tabs.get(s))) === true);
    // The frame of the other site cannot be read from the page; wait until it answers a probe through its own origin.
    await sleep(300);
  }
  /** `upload_file` on the session's tab. */
  const up = (s, target, files, timeoutMs) => h.upload(s, target, files, timeoutMs).then((op) => op);
  const upOk = async (s, target, files, timeoutMs) => {
    const op = await up(s, target, files, timeoutMs);
    assert.equal(op.state, 'succeeded', JSON.stringify(op));
    return op.result;
  };
  const failsWith = async (s, target, files, code) => {
    const op = await up(s, target, files);
    assert.equal(op.state, 'failed', JSON.stringify(op));
    assert.match(op.error, new RegExp(`^${code}: `));
    return op.error;
  };
  const centreOf = (s, expr) => h.evaluate(s, `(() => { const r = (${expr}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`, tabs.get(s));

  const s = await node.session();
  await h.row('0', 'a session on an unattended node opens the upload matrix in real, headful Chromium', async () => {
    await open(s);
    assert.equal(await h.evaluate(s, 'navigator.webdriver', tabs.get(s)), false);
    const ua = await h.evaluate(s, 'navigator.userAgent', tabs.get(s));
    assert.ok(!/Headless/i.test(ua), ua);
    return ua;
  });

  await row(1, 'Visible <input type=file> in a form, sent by its submit button', async () => {
    await open(s);
    const bytes = crypto.randomBytes(120_000);
    assert.deepEqual(await upOk(s, { selector: '#visible' }, [['tax return 2025.pdf', bytes]]), { set: 1, mechanism: 'input', verified: true });
    // Choosing does not send it: the form does, when its button is pressed.
    await nothingFor('visible', 500);
    await h.act(s, { type: 'click', selector: '#submit1', tab_id: tabs.get(s) });
    const [got] = await sink.receivedFor('visible', 1);
    one(got, bytes, 'tax return 2025.pdf');
    assert.equal(got.field, 'document');
    return 'multipart from the form\'s own submit (field "document")';
  });

  await row(2, 'Hidden input behind a styled label, and behind a styled button that clicks it', async () => {
    await open(s);
    const a = Buffer.from('behind a label\n');
    assert.deepEqual(await upOk(s, { selector: '#label2' }, [['label.txt', a]]), { set: 1, mechanism: 'input', verified: true });
    const [got] = await sink.receivedFor('hidden2', 1);
    one(got, a, 'label.txt');
    assert.equal(got.fields.trusted, 'true');
    // A button whose script clicks a hidden input names no input the page can resolve: its click opens the chooser, which
    // is intercepted and answered (no native dialog).
    const b = Buffer.from('behind a button\n');
    assert.deepEqual(await upOk(s, { selector: '#button2' }, [['button.txt', b]]), { set: 1, mechanism: 'chooser', verified: true });
    one((await sink.receivedFor('hidden2b', 1))[0], b, 'button.txt');
    return 'label: mechanism input; scripted button: mechanism chooser (intercepted, no dialog)';
  });

  await row(3, '`multiple` input, three files', async () => {
    await open(s);
    const files = [['c-third.txt', Buffer.from('3\n')], ['a-first.txt', Buffer.from('1\n')], ['b-second.txt', crypto.randomBytes(9000)]];
    assert.deepEqual(await upOk(s, { selector: '#multi' }, files), { set: 3, mechanism: 'input', verified: true });
    const got = await sink.receivedFor('multi', 3);
    assert.deepEqual(got.map((g) => [g.name, g.sha256, g.index]), files.map(([n, b], i) => [n, sha256(b), i]));
  });

  await row(4, 'Single input, two files', async () => {
    await open(s);
    await failsWith(s, { selector: '#single' }, [['one.txt', Buffer.from('1')], ['two.txt', Buffer.from('2')]], 'FIELD_SINGLE');
    await nothingFor('single');
    assert.equal(await h.evaluate(s, `document.getElementById('single').files.length`, tabs.get(s)), 0);
  });

  await row(5, '`accept=".pdf"` given a PNG', async () => {
    await open(s);
    const r = await upOk(s, { selector: '#pdfonly' }, [['receipt.png', PNG_BODY]]);
    assert.deepEqual(r, { set: 1, mechanism: 'input', field_accepts: '.pdf', verified: true });
    one((await sink.receivedFor('pdfonly', 1))[0], PNG_BODY, 'receipt.png');
    return 'Chrome sets it; the result reports field_accepts ".pdf" (the console tool tells the model the type may not match)';
  });

  await row(6, 'Input inside an iframe (same origin, and another site)', async () => {
    await open(s);
    const a = Buffer.from('in a frame\n');
    assert.equal((await upOk(s, { selector: '#frame6 >>> #framed' }, [['framed.txt', a]])).mechanism, 'input');
    one((await sink.receivedFor('framed', 1))[0], a, 'framed.txt');
    // A frame of another site cannot be read from the page: the point on it is clicked, and the chooser it opens is answered.
    const at = await centreOf(s, `document.getElementById('frame6x')`);
    const b = crypto.randomBytes(4000);
    const r = await upOk(s, at, [['other-site.bin', b]]);
    assert.equal(r.mechanism, 'chooser', JSON.stringify(r));
    const [got] = await sink.receivedFor('framed-other', 1);
    one(got, b, 'other-site.bin');
    assert.equal(got.host, new URL(h.siteOther).host);
    return `same origin: input by selector; other site (${new URL(h.siteOther).hostname}): chooser, by position`;
  });

  await row(7, 'Input inside a shadow root (open, and closed)', async () => {
    await open(s);
    const a = Buffer.from('open shadow\n');
    assert.equal((await upOk(s, { selector: '#shadow7 >>> #inner' }, [['open.txt', a]])).mechanism, 'input');
    one((await sink.receivedFor('shadowed', 1))[0], a, 'open.txt');
    const b = Buffer.from('closed shadow\n');
    const r = await upOk(s, { selector: '#closed7' }, [['closed.txt', b]]);
    assert.equal(r.mechanism, 'chooser', JSON.stringify(r));
    one((await sink.receivedFor('closed', 1))[0], b, 'closed.txt');
    return 'open root: input; closed root (nothing to resolve from the page): chooser';
  });

  await row(8, 'Input created by script only after the button is clicked', async () => {
    await open(s);
    const bytes = crypto.randomBytes(30_000);
    assert.deepEqual(await upOk(s, { selector: '#later8' }, [['made later.bin', bytes]]), { set: 1, mechanism: 'chooser', verified: true });
    const [got] = await sink.receivedFor('later', 1);
    one(got, bytes, 'made later.bin');
    assert.equal(got.fields.trusted, 'true');
  });

  await row(9, 'Site that uploads on choose (no submit)', async () => {
    await open(s);
    const bytes = Buffer.from('sent the moment it is chosen\n');
    assert.equal((await upOk(s, { selector: '#instant9' }, [['instant.txt', bytes]])).mechanism, 'input');
    const [got] = await sink.receivedFor('instant', 1);
    one(got, bytes, 'instant.txt');
    await until('the page to say it uploaded', async () => (await h.evaluate(s, `document.getElementById('status9').textContent`, tabs.get(s))) === 'uploaded', 10_000);
    // Once: the agent's action is one change event, never a retry.
    await sleep(1000);
    assert.equal(sink.received.filter((r) => r.case === 'instant').length, 1);
    assert.equal(await h.evaluate(s, 'window.__sent9', tabs.get(s)), 1);
    return 'received once; the intent recording of the step is proven by the console tool row 9b';
  });

  await row(10, 'Drop zone with a hidden input', async () => {
    await open(s);
    const files = [['scan-1.jpg', crypto.randomBytes(5000)], ['scan-2.jpg', crypto.randomBytes(6000)]];
    assert.deepEqual(await upOk(s, { selector: '#zone10' }, files), { set: 2, mechanism: 'input', verified: true });
    const got = await sink.receivedFor('zone-input', 2);
    assert.deepEqual(got.map((g) => [g.name, g.sha256]), files.map(([n, b]) => [n, sha256(b)]));
  });

  await row(11, 'Drop zone with no input at all', async () => {
    await open(s);
    const files = [['first.bin', crypto.randomBytes(10_000)], ['second.bin', crypto.randomBytes(20_000)]];
    assert.deepEqual(await upOk(s, { selector: '#zone11' }, files), { set: 2, mechanism: 'drop', verified: true });
    const got = await sink.receivedFor('zone-drop', 2);
    assert.deepEqual(got.map((g) => [g.name, g.sha256, g.fields.trusted]), files.map(([n, b]) => [n, sha256(b), 'true']));
    assert.equal(await h.evaluate(s, 'location.pathname', tabs.get(s)), '/files/upload-matrix.html');
    return 'mechanism drop (a trusted drag with the files)';
  });

  if (wants(12) && !needsXdotool(12, '`showOpenFilePicker()`')) {
    await row(12, '`showOpenFilePicker()`', async () => {
      await open(s);
      const bytes = crypto.randomBytes(70_000);
      assert.deepEqual(await upOk(s, { selector: '#picker12' }, [['picked.bin', bytes]], 90_000), { set: 1, mechanism: 'native_chooser', verified: false });
      one((await sink.receivedFor('picker', 1, { timeoutMs: 20_000 }))[0], bytes, 'picked.bin');
      assert.equal(await h.evaluate(s, 'window.__picker', tabs.get(s)), 'resolved');
      return 'the native GTK dialog of Chromium, answered with xdotool under Xvfb (no window manager)';
    });
  }

  await row(13, 'Site reads the file in the page (FileReader) and posts JSON', async () => {
    await open(s);
    const bytes = crypto.randomBytes(200_000);
    await upOk(s, { selector: '#reader13' }, [['read in the page.bin', bytes]]);
    const [got] = await sink.receivedFor('reader', 1);
    one(got, bytes, 'read in the page.bin');
    assert.equal(got.via, 'json');
  });

  await row(14, 'Chunked upload by the site (several requests)', async () => {
    await open(s);
    const bytes = crypto.randomBytes(5 * MIB + 12_345);
    await upOk(s, { selector: '#chunked14' }, [['sliced.bin', bytes]]);
    const [got] = await sink.receivedFor('chunked', 1, { timeoutMs: 30_000 });
    one(got, bytes, 'sliced.bin');
    assert.equal(got.requests, 6);
    return '6 requests of 1 MiB slices, reassembled in order';
  });

  await row(15, '500 MB file', async () => {
    // Its own session, so its end can be watched removing the staged copy.
    const big = await node.session();
    await open(big);
    const file = streamed('upload-500', NODE_MAX_FILE_BYTES);
    const before = { agent: memoryOf(node.agent.pid), control: memoryOf(control.pid), test: process.memoryUsage().rss };
    const t = Date.now();
    const ref = await h.fileRef(big, 'archive 500.bin', file);
    const staged = Date.now();
    const r = await upOk(big, { selector: '#large15' }, [ref], 20 * 60_000);
    assert.deepEqual(r, { set: 1, mechanism: 'input', verified: true });
    // What the console does once the action settled: the node copied the bytes, so the transfer goes.
    assert.equal((await h.api('DELETE', `/v1/transfers/${ref.transfer_id}`)).status, 204);
    const [got] = await sink.receivedFor('large', 1, { timeoutMs: 10 * 60_000 });
    const total = Date.now() - t;
    assert.equal(got.size, file.size);
    assert.equal(got.sha256, file.sha256);
    const after = { agent: memoryOf(node.agent.pid), control: memoryOf(control.pid) };
    const grew = { agent: after.agent.peak - before.agent.peak, control: after.control.peak - before.control.peak };
    for (const [who, bytes] of Object.entries(grew)) assert.ok(bytes < FLAT_MEMORY_BYTES, `the ${who}'s peak memory grew by ${Math.round(bytes / MIB)} MiB while 500 MiB passed through`);
    // The site's server (this process) read it as a stream too.
    const testGrew = process.memoryUsage().rss - before.test;
    assert.ok(testGrew < 128 * MIB, `the site's server grew by ${Math.round(testGrew / MIB)} MiB`);
    // Staged while the session lives (the page reads it from disk), gone when it ends.
    assert.equal(find(join(staging, big)).length, 1);
    await h.endSession(big);
    await until('the 500 MiB staged copy to go', () => find(join(staging, big)).length === 0 && !existsSync(join(staging, big)), 30_000);
    assert.deepEqual(h.spooled(), [], 'the transfer store still holds the file');
    return `${Math.round((staged - t) / 1000)} s into the transfer store, ${Math.round(total / 1000)} s until the site had it; peak memory grew by ${Math.round(grew.agent / MIB)} MiB (node agent), ${Math.round(grew.control / MIB)} MiB (control plane); staging removed at the session's end`;
  });

  await row(16, 'Name with spaces, accents and emoji', async () => {
    await open(s);
    const name = 'Résumé — año 報告 📄 (final).txt';
    const bytes = Buffer.from('nombre\n');
    await upOk(s, { selector: '#names16' }, [[name, bytes]]);
    one((await sink.receivedFor('names', 1))[0], bytes, name);
    return 'Chromium under LC_ALL=C.UTF-8 (the agent launches it so when the locale is C, #1143); see 16b';
  });

  await row('16b', 'The same name on a node whose own locale is C', async () => {
    // The agent starts Chromium with LC_ALL=C.UTF-8 when its own locale is C (#1143): Chrome in a C locale drops such a
    // name without an error (#1134). The upload still arrives under its name.
    const cNode = await h.startUnattendedNode({ name: 'upload-matrix-c-locale', extraEnv: { LC_ALL: 'C', LANG: 'C' } });
    const cs = await cNode.session();
    try {
      await open(cs);
      const name = 'año 報告 📄.csv';
      const bytes = Buffer.from('fecha\n');
      await upOk(cs, { selector: '#names16' }, [[name, bytes]]);
      one((await sink.receivedFor('names', 1))[0], bytes, name);
      await h.endSession(cs);
      await until('the C-locale node\'s staging to empty', () => find(cNode.stagingDir()).length === 0, 20_000);
    } finally {
      await cNode.stop();
    }
  });

  await row(17, 'Two sessions upload different files at the same time on one profile', async () => {
    const a = s;
    const b = await node.session();
    try {
      await open(a, h.site, 'A');
      await open(b, h.site, 'B');
      // Both pages stay loaded: `open` cleared the record only before each page.
      sink.clear();
      const fa = crypto.randomBytes(300_000);
      const fb = crypto.randomBytes(310_000);
      // Each file is staged as its own session's transfer, then both actions are sent at once.
      const [ra, rb] = [await h.fileRef(a, 'mine-a.bin', fa), await h.fileRef(b, 'mine-b.bin', fb)];
      const [oa, ob] = await Promise.all([
        h.run(a, { type: 'upload_file', target: { selector: '#multi' }, files: [ra], tab_id: tabs.get(a) }),
        h.run(b, { type: 'upload_file', target: { selector: '#multi' }, files: [rb], tab_id: tabs.get(b) }),
      ]);
      for (const r of [ra, rb]) assert.equal((await h.api('DELETE', `/v1/transfers/${r.transfer_id}`)).status, 204);
      assert.equal(oa.state, 'succeeded', JSON.stringify(oa));
      assert.equal(ob.state, 'succeeded', JSON.stringify(ob));
      one((await sink.receivedFor('multi', 1, { who: 'A' }))[0], fa, 'mine-a.bin');
      one((await sink.receivedFor('multi', 1, { who: 'B' }))[0], fb, 'mine-b.bin');
      await sleep(500);
      assert.equal(sink.received.filter((r) => r.case === 'multi').length, 2, 'a page received the other session\'s file');
      // Each session staged under its own directory.
      assert.deepEqual(find(join(staging, a)).filter((f) => f.endsWith('mine-a.bin')).length, 1);
      assert.deepEqual(find(join(staging, b)).map((f) => f.split('/').pop()), ['mine-b.bin']);
    } finally {
      await h.endSession(b);
    }
    await until('the second session\'s staging to go', () => !existsSync(join(staging, b)), 20_000);
    return 'one Chromium, one profile, a tab each; both actions in flight together';
  });

  await row(18, 'Disabled input', async () => {
    await open(s);
    await failsWith(s, { selector: '#disabled18' }, [['x.txt', Buffer.from('x')]], 'FIELD_DISABLED');
    await nothingFor('disabled');
  });

  await row(19, 'Download on site A then upload to site B in one session', async () => {
    // Site A: the download fixture's statement link, in the session's tab.
    const tab = tabs.get(s);
    await h.act(s, { type: 'navigate', url: `${h.site}/files/matrix.html`, tab_id: tab });
    await until('site A', async () => (await h.evaluate(s, `!!document.getElementById('attachment')`, tab)) === true);
    await h.act(s, { type: 'activate_tab', tab_id: tab });
    await h.act(s, { type: 'click', selector: '#attachment', tab_id: tab });
    const d = await h.nextDownload(s, 'statement.csv');
    assert.equal(d.state, 'complete', JSON.stringify(d));
    // Off the node into the transfer store (what the console stores), and back as the upload's transfer: the bytes the
    // console's store would hold, never the node's copy.
    const pulled = await h.act(s, { type: 'download_pull', download_id: d.download_id }, 120_000);
    const content = await fetch(`${h.controlUrl}/v1/transfers/${pulled.transfer_id}/content`, { headers: { authorization: `Bearer ${h.token}` } });
    const bytes = Buffer.from(await content.arrayBuffer());
    assert.equal((await h.api('DELETE', `/v1/transfers/${pulled.transfer_id}`)).status, 204);
    const expected = h.fixture.expected('statement.csv');
    assert.equal(sha256(bytes), expected.sha256);
    // Site B: another site (another host name), the same session.
    await open(s, h.siteOther);
    await upOk(s, { selector: '#single' }, [['statement.csv', bytes]]);
    const [got] = await sink.receivedFor('single', 1);
    assert.equal(got.host, new URL(h.siteOther).host);
    assert.equal(got.sha256, expected.sha256);
    assert.equal(got.size, expected.size);
    return `site A ${new URL(h.site).host} sent sha256 ${expected.sha256.slice(0, 12)}…, site B ${new URL(h.siteOther).host} received the same`;
  });

  // --- the console's upload_file tool on this stack -----------------------------------------------------------------
  const consoleRows = [
    ['9b', 'Site that uploads on choose, through the console tool: received once, the step intent-recorded'],
    [20, 'Upload a file the owner added on the Files page'],
    [21, 'Stop pressed during staging'],
    ['T', 'The console `upload_file` tool and `mail_attachment_to_browser`\'s upload on real Chromium (#1150)'],
  ];
  if (consoleRows.some(([id]) => wants(String(id).replace(/[a-z]$/, '')) || wants(id))) {
    const apiDir = join(h.root, 'console', 'apps', 'api');
    const jestBin = join(h.root, 'console', 'node_modules', '.bin', 'jest');
    const built = existsSync(join(h.root, 'console', 'packages', 'hexactra-files-agent', 'dist', 'index.js'));
    if (process.env.HEXACTRA_E2E_CONSOLE !== '1' || !existsSync(jestBin) || !built) {
      const why = process.env.HEXACTRA_E2E_CONSOLE !== '1' ? 'HEXACTRA_E2E_CONSOLE is not 1 (CI sets it, with the console installed and its packages built)' : 'the console is not installed or its packages are not built (cd console && npm ci && npm run build:packages)';
      if (inCi) for (const [id, name] of consoleRows) await h.row(id, name, async () => assert.fail(`the console tool rows must run in CI: ${why}`));
      else for (const [id, name] of consoleRows) h.notVerified(id, name, why);
    } else {
      // A session opened for an owner, as the console opens a run's: its transfers are that owner's (#1141).
      const owner = 'e2e-owner-1151';
      const cs = await node.session({ owner_id: owner });
      await open(cs);
      const out = join(h.work, 'console-jest.json');
      const env = {
        ...process.env,
        HEXACTRA_E2E_FABRIC_URL: h.controlUrl,
        HEXACTRA_E2E_FABRIC_TOKEN: h.token,
        HEXACTRA_E2E_SESSION: cs,
        HEXACTRA_E2E_TAB: String(tabs.get(cs)),
        HEXACTRA_E2E_SITE: h.site,
        HEXACTRA_E2E_STAGING: join(staging, cs),
        HEXACTRA_E2E_OWNER: owner,
      };
      // The jest file reads what the site received through this endpoint of the test's server.
      const received = (await import('node:http')).createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/received') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ received: sink.received, requests: sink.requests, errors: sink.errors }));
        if (u.pathname === '/clear') return void (sink.clear(), res.writeHead(204).end());
        res.writeHead(404).end();
      });
      await new Promise((r) => received.listen(0, '127.0.0.1', r));
      env.HEXACTRA_E2E_RECEIVED = `http://127.0.0.1:${received.address().port}`;
      const child = spawn(jestBin, ['--config', './test/real-chrome/jest.config.js', '--runInBand', '--json', `--outputFile=${out}`], { cwd: apiDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.on('data', (d) => (log += d));
      child.stderr.on('data', (d) => (log += d));
      const code = await new Promise((r) => child.once('exit', r));
      received.close();
      h.logs['console-jest'] = log;
      const report = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
      const results = report?.testResults?.flatMap((f) => f.assertionResults) ?? [];
      for (const [id, name] of consoleRows) {
        await h.row(id, name, async () => {
          const mine = results.filter((t) => t.title.startsWith(`[${id}]`));
          assert.ok(report, `jest wrote no report (exit ${code}): ${log.split('\n').slice(-30).join('\n')}`);
          assert.ok(mine.length > 0, `no console test is named [${id}]`);
          for (const t of mine) assert.equal(t.status, 'passed', `${t.title}: ${t.status}\n${(t.failureMessages ?? []).join('\n')}`);
          return mine.map((t) => t.title.replace(/^\[[^\]]+\]\s*/, '')).join('; ');
        });
      }
      if (code !== 0 && results.every((t) => t.status === 'passed')) h.fail(new Error(`the console jest run exited ${code}:\n${log.split('\n').slice(-40).join('\n')}`));
      await h.endSession(cs);
    }
  }

  // --- the extension without access to file URLs (what a force-installed extension has on a real node) ----------------
  if (wants(22) && !needsXdotool(22, 'The extension without access to file URLs')) {
    await row(22, 'The extension without access to file URLs', async () => {
      const attended = await h.startAttendedNode({ name: 'upload-matrix-no-file-access' });
      try {
        // The person's Chrome, with "Allow access to file URLs" switched off for the Hexactra extension while it was closed.
        await attended.restartChrome(() => {
          let switched = 0;
          for (const name of ['Secure Preferences', 'Preferences']) {
            const file = join(attended.userDataDir, 'Default', name);
            if (!existsSync(file)) continue;
            const j = JSON.parse(readFileSync(file, 'utf8'));
            for (const [, entry] of Object.entries(j.extensions?.settings ?? {})) {
              if (String(entry.path ?? '') !== h.extensionDir) continue;
              entry.newAllowFileAccess = false;
              switched += 1;
            }
            writeFileSync(file, JSON.stringify(j));
          }
          assert.ok(switched > 0, 'the extension was not found in the profile\'s preferences');
        });
        assert.equal(await attended.inServiceWorker('new Promise((r) => chrome.extension.isAllowedFileSchemeAccess(r))'), false, 'file access is still on');
        const as = await attended.session();
        await open(as);
        // A plain file field: the agent clicks it and answers the native dialog with the one file.
        const bytes = crypto.randomBytes(25_000);
        assert.deepEqual(await upOk(as, { selector: '#names16' }, [['no access.bin', bytes]], 90_000), { set: 1, mechanism: 'native_chooser', verified: true });
        one((await sink.receivedFor('names', 1, { timeoutMs: 20_000 }))[0], bytes, 'no access.bin');
        // The native dialog takes one file per upload.
        await failsWith(as, { selector: '#multi' }, [['a.txt', Buffer.from('a')], ['b.txt', Buffer.from('b')]], 'FILE_ACCESS_OFF');
        // A drop zone with no input cannot be dropped on without file access, and opens no dialog.
        const off = await up(as, { selector: '#zone11' }, [['dropped.txt', Buffer.from('d')]], 60_000);
        assert.equal(off.state, 'failed', JSON.stringify(off));
        assert.match(off.error, /^FILE_ACCESS_OFF: /);
        await nothingFor('zone-drop');
        await h.endSession(as);
        await until('the attended node\'s staging to empty', () => find(attended.stagingDir()).length === 0, 20_000);
        return 'file field: native_chooser (one file); two files and a drop zone without input: FILE_ACCESS_OFF';
      } finally {
        await attended.stop();
      }
    });
  }

  h.notVerified('12/22-desktop', 'The native file dialog on a real desktop (GNOME portal, KDE, a window manager) and in branded Google Chrome', 'this runner has Xvfb without a window manager and Chrome for Testing / Playwright Chromium: the dialog is GTK\'s own; a portal or KDE dialog, and branded Chrome\'s force-installed extension, need a real node (#1162)');

  await h.row('end', 'After the suite, every staging directory on the node is empty', async () => {
    await h.endSession(s);
    await until('every staging directory to be empty', () => find(staging).length === 0 && find(join(h.work, 'state', 'hexactra', 'staging')).length === 0, 30_000);
    assert.deepEqual(sink.errors, []);
    // Every transfer was deleted once its upload settled: the transfer store holds nothing.
    assert.deepEqual(h.spooled(), []);
    // No staged path in any answer to an upload (a download's own answers name its path on the node: #1144).
    const uploads = h.answers.filter((a) => a.includes('"type":"upload_file"'));
    assert.ok(uploads.length >= 20 || only, `${uploads.length} upload answers`);
    for (const a of uploads) assert.ok(!a.includes('hexactra-staging') && !a.includes(h.work), `a node path is in an answer: ${a.slice(0, 300)}`);
    for (const [who, log] of Object.entries(h.logs)) assert.ok(!log.includes(`${staging}/`), `a staged path is in the ${who} log`);
    return `${uploads.length} upload answers and every log checked for staged paths`;
  });
} catch (e) {
  h.fail(e);
}
process.exit(await h.finish());
