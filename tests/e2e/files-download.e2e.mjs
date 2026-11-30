#!/usr/bin/env node
// The download matrix (E57.13, #1147): every way Chrome downloads a file, on real, headful Chromium.
//
//   test -> hexactra-control (transfer store) <- hexactra-agent (download_pull) <- the node's disk <- Chromium
//                                                 native host -> Hexactra extension (attribution, routing, outcomes)
//
// Each row of the issue's table is one row here. A row starts a download the way a website does, waits for the
// extension to report it to the session, moves it off the node with `download_pull`, and compares the size and the
// sha256 of what reached the transfer store with what the fixture site sent. A row whose expected end is a failure
// checks the typed outcome and that nothing was stored and nothing is left on the node.
//
// "Stored" here is the fabric's half: the bytes are in the control plane's transfer store, where the console reads
// them (#1146). What the console does next (the sniffed type, the mismatch note, the words the owner reads) is proven
// in the console's own tests, on the same shapes: console/apps/api/test/agent-files-type.spec.ts and
// console/packages/hexactra-files-agent/test/ (results.spec.ts, wait-for-download.spec.ts).
//
// Most rows run on an unattended node (the agent launches Chromium). The rows about a person's own Chrome run on an
// attended node (the test starts a Chromium that stands for it).
//
// A row never passes by being skipped. A row this machine cannot produce is printed as "not verified here" with the
// reason, and is not counted as passed.
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-download.e2e.mjs
//   HEXACTRA_E2E_ROWS=1,6,13   only these rows (development; CI runs them all)

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';
import { createHarness, until, sleep, find, memoryOf } from './lib/files-harness.mjs';
import { MIB, NODE_MAX_FILE_BYTES, HOSTILE_NAMES, PNG_BODY, HTML_AS_PDF_BODY, sha256, streamedSha256 } from './remote-fixture/files/fixture.mjs';

// The time a 500 MiB file may take from the click to the transfer store (documented in console/docs/files.md).
const HUGE_BUDGET_MS = 10 * 60_000;
// How much the node agent's and the control plane's memory may grow while 500 MiB pass through them.
const FLAT_MEMORY_BYTES = 150 * MIB;

const only = process.env.HEXACTRA_E2E_ROWS ? new Set(process.env.HEXACTRA_E2E_ROWS.split(',').map((s) => s.trim())) : null;
if (only && process.env.CI) throw new Error('HEXACTRA_E2E_ROWS is for development: CI runs every row');

const h = await createHarness({ prefix: 'hexactra-download-e2e-' });
const fx = h.fixture;
const siteHost = new URL(h.site).hostname;
const otherHost = new URL(h.siteOther).hostname;
const row = (id, name, fn) => (only && !only.has(String(id).replace(/[a-z]$/, '')) && !only.has(String(id)) ? undefined : h.row(id, name, fn));
const of = (text) => ({ size: Buffer.byteLength(text), sha256: sha256(text) });

try {
  const control = await h.startControl();

  // =====================================================================================================================
  // An unattended node.
  const node = await h.startUnattendedNode({ name: 'download-e2e-node', maxBrowsers: 2 });
  const dir = node.downloadsDir();
  const s = await node.session();
  const page = `${h.site}/files/matrix.html`;
  let mainTab;
  /** Open the matrix page in the session's main tab. */
  async function open(query = '') {
    const op = await h.act(s, { type: 'navigate', url: `${page}${query}`, ...(mainTab === undefined ? {} : { tab_id: mainTab }) });
    mainTab ??= op.tab_id ?? (await h.act(s, { type: 'tabs' })).tabs.find((t) => t.active)?.id;
    await until('the page', async () => (await h.evaluate(s, `document.readyState === 'complete' && !!document.getElementById('frame')`, mainTab)) === true);
  }
  /** A trusted click on the session's main tab, which is brought to the front first (a click needs its tab in front). */
  async function click(selector, tabId = mainTab) {
    await h.act(s, { type: 'activate_tab', tab_id: tabId });
    await h.act(s, { type: 'click', selector, tab_id: tabId });
  }
  /** What a script of the page does: an `<a>` made and clicked, with no person's gesture. */
  const scriptSave = (session, href, name, tabId) => h.evaluate(session, `save(${JSON.stringify(href)}, ${JSON.stringify(name)}); 1`, tabId);
  const stored = (d, expected, opts) => h.assertStored(s, d, expected, { downloadsDir: dir, ...opts });
  /** Nothing of a download is on the node: no file under its directory, no partial file anywhere. */
  function assertNothingOnNode(d) {
    assert.ok(!existsSync(join(dir, 'Hexactra', s, String(d.download_id))) || find(join(dir, 'Hexactra', s, String(d.download_id))).length === 0, `files are left for download ${d.download_id}`);
  }
  const partials = () => find(dir).filter((f) => f.endsWith('.crdownload'));

  await h.row('0', 'a session on an unattended node opens the fixture site in real, headful Chromium', async () => {
    await open();
    assert.equal(await h.evaluate(s, 'navigator.webdriver', mainTab), false);
    assert.match(await h.evaluate(s, 'navigator.userAgent', mainTab), /Chrome\//);
    assert.ok(!/Headless/i.test(await h.evaluate(s, 'navigator.userAgent', mainTab)));
    return await h.evaluate(s, 'navigator.userAgent', mainTab);
  });

  // Row 24 starts here and is collected below: its two downloads begin 20 seconds after the click, in a tab of their
  // own, while the other rows run.
  let delayedTab;
  let delayedAt;
  if (!only || only.has('24')) {
    delayedTab = (await h.act(s, { type: 'new_tab', url: page })).tab_id;
    await until('the second tab', async () => (await h.evaluate(s, `document.readyState === 'complete'`, delayedTab)) === true);
    await click('#delayed', delayedTab);
    delayedAt = Date.now();
    await h.act(s, { type: 'activate_tab', tab_id: mainTab });
  }

  await row(1, 'Link, response Content-Disposition: attachment', async () => {
    await click('#attachment');
    const d = await h.nextDownload(s, 'statement.csv');
    assert.equal(d.rule, 'request_tab');
    assert.equal(d.mime, 'text/csv');
    assert.equal(d.origin_domain, siteHost);
    const pulled = await stored(d, fx.expected('statement.csv'));
    assert.equal(pulled.mime_hint, 'text/csv');
    assert.equal(pulled.origin_domain, siteHost);
    // The session was told, once, on one of its operations.
    assert.deepEqual(h.announced.get(s).filter((a) => a.download_id === d.download_id).map((a) => a.name), ['statement.csv']);
    assert.ok(!JSON.stringify(pulled).includes(dir), 'a node path left the node');
  });

  await row(2, '<a download="name.csv"> same origin', async () => {
    await click('#adownload');
    const d = await h.nextDownload(s, 'named.csv');
    assert.equal(d.rule, 'request_tab');
    await stored(d, fx.expected('plain.csv'));
  });

  await row(3, 'Blob URL made by script, clicked by script', async () => {
    await click('#blob');
    const d = await h.nextDownload(s, 'blob.csv');
    assert.equal(d.rule, 'page_origin');
    assert.equal(d.origin_domain, siteHost);
    await stored(d, of('made,by,script\n'));
  });

  await row(4, 'data: URL', async () => {
    await click('#data');
    const d = await h.nextDownload(s, 'data.txt');
    assert.equal(d.rule, 'page_origin');
    await stored(d, of('hello from a data url\n'));
  });

  await row('4b', 'data: URL from a page that sends no referrer: unattributed, nothing stored', async () => {
    await open('?noref=1');
    const before = (await h.poll(s)).unattributed_total;
    const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
    await click('#data');
    let polled;
    await until('the unattributed download to be counted', async () => (polled = await h.poll(s)).unattributed_total === before + 1, 20_000);
    await sleep(1_000);
    polled = await h.poll(s);
    assert.deepEqual(polled.downloads.filter((d) => !known.has(d.download_id) && d.name === 'data.txt'), [], 'a download no rule gives to one session was reported to it');
    // Cancelled and erased: no file anywhere under the profile's download directory.
    assert.deepEqual(find(dir).filter((f) => /data\.txt/.test(f)), []);
    await open();
  });

  await row(5, 'Form POST whose response is a file', async () => {
    await click('#post');
    const d = await h.nextDownload(s, 'post.csv');
    assert.equal(d.rule, 'request_tab');
    await stored(d, fx.expected('post.csv'));
    assert.ok(fx.hits.some((x) => x.path === '/dl/post' && x.method === 'POST'));
    // The form's answer was a file: the page is still the one the form was on.
    assert.equal(await h.evaluate(s, 'location.pathname', mainTab), '/files/matrix.html');
  });

  await row(6, 'Redirect chain ending on another host (signed link style)', async () => {
    await click('#redirect');
    const d = await h.nextDownload(s, 'signed.pdf');
    assert.equal(d.rule, 'request_tab');
    // The bytes came from the other host; the origin the owner reads is the site of the page they were downloaded from.
    assert.ok(fx.hits.some((x) => x.path === '/dl/signed' && x.host.startsWith(otherHost)));
    assert.equal(d.origin_domain, siteHost);
    const pulled = await stored(d, fx.expected('signed.pdf'));
    assert.equal(pulled.origin_domain, siteHost);
  });

  await row(7, 'Link that opens a new tab which downloads and closes', async () => {
    const tabsBefore = (await h.act(s, { type: 'tabs' })).tabs.length;
    // target=_blank: Chrome opens a tab, sees a download, and closes the tab at once.
    await click('#blank');
    const blank = await h.nextDownload(s, 'blank.csv');
    assert.equal(blank.rule, 'request_tab');
    await stored(blank, fx.expected('blank.csv'));
    // window.open: a popup that starts the download and closes itself.
    await click('#popup');
    const popup = await h.nextDownload(s, 'popup.csv');
    assert.equal(popup.rule, 'request_tab');
    await stored(popup, fx.expected('popup.csv'));
    await until('the new tabs to be closed', async () => (await h.act(s, { type: 'tabs' })).tabs.length === tabsBefore, 15_000);
  });

  await row(8, 'Download started inside an iframe', async () => {
    // A frame of another site; the click is a real pointer click at a point inside it.
    await h.act(s, { type: 'activate_tab', tab_id: mainTab });
    const at = await h.evaluate(s, `(() => { const f = document.getElementById('frame'); f.scrollIntoView({ block: 'center' }); const r = f.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`, mainTab);
    await h.act(s, { type: 'click_at', x: at.x, y: at.y, tab_id: mainTab });
    const d = await h.nextDownload(s, 'framed.csv');
    assert.equal(d.rule, 'request_tab');
    // The frame's own site started it.
    assert.equal(d.origin_domain, otherHost);
    await stored(d, fx.expected('framed.csv'));
  });

  await row(9, 'One click starts three files (unattended)', async () => {
    await click('#multi');
    const three = await h.nextDownloads(s, (d) => /^multi-[123]\.csv$/.test(d.name), { count: 3 });
    assert.deepEqual(three.map((d) => d.name).sort(), ['multi-1.csv', 'multi-2.csv', 'multi-3.csv']);
    for (const d of three) await stored(d, fx.expected(d.name));
    return 'all three stored: the node allows several downloads from one click (automatic_downloads: 1)';
  });

  await row(10, 'Same file name twice in a row', async () => {
    await click('#attachment');
    await click('#attachment');
    const [first, second] = await h.nextDownloads(s, 'statement.csv', { count: 2 });
    assert.notEqual(first.download_id, second.download_id);
    // Both keep the name: each is alone in a directory of its own.
    assert.equal(first.name, 'statement.csv');
    assert.equal(second.name, 'statement.csv');
    assert.notEqual(dirname(first.path), dirname(second.path));
    await stored(first, fx.expected('statement.csv'));
    await stored(second, fx.expected('statement.csv'));
  });

  await row(24, 'Download started 20 seconds after the click (delayed by script)', async () => {
    const blob = await h.nextDownload(s, 'delayed-blob.csv', { timeoutMs: 45_000 });
    const net = await h.nextDownload(s, 'delayed-net.csv', { timeoutMs: 45_000 });
    const waited = Date.parse(blob.started_at) - delayedAt;
    assert.ok(waited >= 19_000, `the download began ${waited} ms after the click`);
    // Many other actions ran on other tabs in between: no rule looks at "the action that was running".
    assert.equal(blob.rule, 'page_origin');
    assert.equal(net.rule, 'request_tab');
    await stored(blob, of('made,after,a,while\n'));
    await stored(net, fx.expected('delayed-net.csv'));
    await h.act(s, { type: 'close_tab', tab_id: delayedTab });
    await h.act(s, { type: 'activate_tab', tab_id: mainTab });
    return `both began ${Math.round(waited / 1000)} s after the click`;
  });

  await row('11a', 'Two sessions on two profiles download the same name at the same time', async () => {
    const other = await node.session({ profile: 'second', create_profile: true });
    try {
      await h.act(other, { type: 'navigate', url: page });
      const otherTab = (await h.act(other, { type: 'tabs' })).tabs.find((t) => t.active).id;
      await Promise.all([scriptSave(s, '/dl/attachment?name=shared.csv&who=first', '', mainTab), scriptSave(other, '/dl/attachment?name=shared.csv&who=second', '', otherTab)]);
      const [mine, theirs] = await Promise.all([h.nextDownload(s, 'shared.csv'), h.nextDownload(other, 'shared.csv')]);
      assert.equal((await h.poll(s)).downloads.filter((d) => d.name === 'shared.csv').length, 1);
      assert.equal((await h.poll(other)).downloads.filter((d) => d.name === 'shared.csv').length, 1);
      // Neither can reach the other's.
      assert.match((await h.run(s, { type: 'download_pull', download_id: 999_999 })).error, /^DOWNLOAD_NOT_FOUND: /);
      await stored(mine, fx.expected('shared.csv#first'));
      await h.assertStored(other, theirs, fx.expected('shared.csv#second'), { downloadsDir: node.downloadsDir('second') });
    } finally {
      await h.endSession(other);
    }
  });

  await row('11b', 'Two sessions on one profile download the same name at the same time', async () => {
    const other = await node.session();
    let otherTab;
    try {
      otherTab = (await h.act(other, { type: 'new_tab', url: `${h.siteOther}/files/matrix.html` })).tab_id;
      await until('the other session\'s tab', async () => (await h.evaluate(other, `document.readyState === 'complete' && typeof save === 'function'`, otherTab)) === true);
      // Two addresses, one name.
      await Promise.all([scriptSave(s, '/dl/attachment?name=both.csv&who=first', '', mainTab), scriptSave(other, '/dl/attachment?name=both.csv&who=second', '', otherTab)]);
      const [mine, theirs] = await Promise.all([h.nextDownload(s, 'both.csv'), h.nextDownload(other, 'both.csv')]);
      assert.notEqual(mine.download_id, theirs.download_id);
      // Each session sees its own and only its own; the other's id answers DOWNLOAD_NOT_FOUND.
      assert.ok(!(await h.poll(s)).downloads.some((d) => d.download_id === theirs.download_id));
      assert.ok(!(await h.poll(other)).downloads.some((d) => d.download_id === mine.download_id));
      const foreign = await h.run(s, { type: 'download_pull', download_id: theirs.download_id });
      assert.match(foreign.error, /^DOWNLOAD_NOT_FOUND: /);
      await stored(mine, fx.expected('both.csv#first'));
      await h.assertStored(other, theirs, fx.expected('both.csv#second'), { downloadsDir: dir });

      // The very same address, at the same moment: the response is seen on tabs of two sessions, so it cannot be told
      // whose each file is. Neither is given to the wrong session; an unattributed one is cancelled and counted.
      const before = (await h.poll(s)).unattributed_total;
      const same = `${h.site}/dl/attachment?name=same-address.csv`;
      await Promise.all([scriptSave(s, same, '', mainTab), scriptSave(other, same, '', otherTab)]);
      await sleep(3_000);
      const [a, b] = [await h.poll(s), await h.poll(other)];
      const got = (p) => p.downloads.filter((d) => d.name === 'same-address.csv');
      assert.ok(got(a).length <= 1 && got(b).length <= 1, 'a session was given two files for one click');
      assert.equal(got(a).length + got(b).length + (a.unattributed_total - before), 2, 'a download was lost silently');
      for (const [session, p] of [[s, a], [other, b]]) for (const d of got(p)) await h.assertStored(session, await h.nextDownload(session, (x) => x.download_id === d.download_id), fx.expected('same-address.csv'), { downloadsDir: dir });
      // Asked for again one at a time, each session gets its own.
      for (const [session, tab] of [[s, mainTab], [other, otherTab]]) {
        if (got(session === s ? a : b).length) continue;
        await scriptSave(session, same, '', tab);
        await h.assertStored(session, await h.nextDownload(session, 'same-address.csv'), fx.expected('same-address.csv'), { downloadsDir: dir });
      }
      return `the same address at the same moment: ${got(a).length + got(b).length} attributed, ${a.unattributed_total - before} unattributed (cancelled); asked again one at a time, each session got its own`;
    } finally {
      if (otherTab !== undefined) await h.run(other, { type: 'close_tab', tab_id: otherTab });
      await h.endSession(other);
      await h.act(s, { type: 'activate_tab', tab_id: mainTab });
    }
  });

  await row(12, 'Zip archive, 50 MB', async () => {
    await click('#zip');
    const d = await h.nextDownload(s, 'archive.zip', { timeoutMs: 120_000 });
    assert.equal(d.mime, 'application/zip');
    // Never unpacked: the archive is the one file of its directory, and its entry is nowhere on the node.
    assert.deepEqual(readdirSync(dirname(d.path)), ['archive.zip']);
    assert.deepEqual(find(node.profiles).filter((f) => f.endsWith('data.bin')), []);
    const pulled = await stored(d, fx.expected('archive.zip'), { timeoutMs: 300_000 });
    assert.deepEqual([...pulled.content.head.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
    return `${Math.round(pulled.size / MIB)} MiB, stored as it came`;
  });

  await row(13, '500 MB file', async () => {
    const size = NODE_MAX_FILE_BYTES;
    const expected = { size, sha256: streamedSha256(size) };
    const before = { agent: memoryOf(node.agent.pid), control: memoryOf(control.pid) };
    const t = Date.now();
    await scriptSave(s, `/dl/huge?size=${size}&name=huge.bin`, '', mainTab);
    const d = await h.nextDownload(s, 'huge.bin', { timeoutMs: HUGE_BUDGET_MS });
    const downloaded = Date.now() - t;
    assert.equal(d.total_bytes, size);
    assert.equal(statSync(d.path).size, size);
    const pulled = await stored(d, expected, { timeoutMs: 1_800_000 });
    const total = Date.now() - t;
    assert.ok(total < HUGE_BUDGET_MS, `500 MiB took ${total} ms, more than the ${HUGE_BUDGET_MS} ms budget`);
    // Flat memory: neither the node agent nor the control plane held the file in memory.
    const after = { agent: memoryOf(node.agent.pid), control: memoryOf(control.pid) };
    const grew = { agent: after.agent.peak - before.agent.rss, control: after.control.peak - before.control.rss };
    for (const [who, bytes] of Object.entries(grew)) assert.ok(bytes < FLAT_MEMORY_BYTES, `the ${who}'s memory grew by ${Math.round(bytes / MIB)} MiB while 500 MiB passed through`);
    assert.equal(pulled.size, size);
    return `${Math.round(total / 1000)} s from the click to the transfer store (download ${Math.round(downloaded / 1000)} s); peak memory grew by ${Math.round(grew.agent / MIB)} MiB (node agent) and ${Math.round(grew.control / MIB)} MiB (control plane)`;
  });

  await row(14, '501 MB file', async () => {
    // Declared: Chrome knows the size from the first response, and the download is stopped before a byte is kept.
    await scriptSave(s, `/dl/huge?size=${NODE_MAX_FILE_BYTES + 1}&name=over-declared.bin`, '', mainTab);
    const declared = await h.nextDownload(s, (d) => d.total_bytes === NODE_MAX_FILE_BYTES + 1, { timeoutMs: 30_000 });
    assert.equal(declared.state, 'too_large');
    assert.equal(declared.path, undefined);
    await h.assertNotStored(s, declared);
    assertNothingOnNode(declared);
    // Not declared: the size is only known as the bytes arrive; the download is stopped when it passes the cap.
    const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
    await scriptSave(s, `/dl/huge?size=${NODE_MAX_FILE_BYTES + MIB}&declared=0&name=over-streamed.bin`, '', mainTab);
    const streamed = await h.nextDownload(s, (d) => !known.has(d.download_id), { timeoutMs: 300_000 });
    assert.equal(streamed.state, 'too_large');
    await h.assertNotStored(s, streamed);
    await until('the partial files to be removed', async () => partials().length === 0 && find(dir).filter((f) => /over-/.test(f)).length === 0, 30_000);
    assertNothingOnNode(streamed);
    return 'declared size: stopped at the first response; undeclared: stopped when the bytes passed 500 MiB';
  });

  await row(15, 'Connection dropped mid-way', async () => {
    await click('#dropped');
    const d = await h.nextDownload(s, (x) => x.total_bytes === MIB && x.state !== 'in_progress', { timeoutMs: 30_000 });
    assert.equal(d.state, 'interrupted', JSON.stringify(d));
    assert.equal(d.reason, 'network', JSON.stringify(d));
    assert.match(d.error, /^NETWORK_/);
    await h.assertNotStored(s, d);
    return `Chrome's code: ${d.error}`;
  });

  await row(16, 'Server answers 404 or 500', async () => {
    const codes = [];
    for (const [selector, status] of [['#gone', 404], ['#broken', 500]]) {
      const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
      await click(selector);
      const d = await h.nextDownload(s, (x) => !known.has(x.download_id), { timeoutMs: 20_000 });
      assert.equal(d.state, 'interrupted', `${status}: ${JSON.stringify(d)}`);
      assert.equal(d.reason, 'server', `${status}: ${JSON.stringify(d)}`);
      await h.assertNotStored(s, d);
      codes.push(`${status}: ${d.error}`);
    }
    // The same through `download_url`.
    const started = await h.act(s, { type: 'download_url', url: `${h.site}/dl/status?code=500` });
    const d = await h.nextDownload(s, (x) => x.download_id === started.download_id, { timeoutMs: 20_000 });
    assert.equal(d.state, 'interrupted');
    assert.equal(d.reason, 'server');
    assert.equal(d.rule, 'agent_started');
    await h.assertNotStored(s, d);
    // The page did not leave for an error page.
    assert.equal(await h.evaluate(s, 'location.pathname', mainTab), '/files/matrix.html');
    return `Chrome's codes: ${codes.join(', ')}`;
  });

  await row(17, 'File Chrome flags as dangerous (.crx)', async () => {
    const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
    await click('#danger');
    const d = await h.nextDownload(s, (x) => !known.has(x.download_id), { timeoutMs: 20_000 });
    assert.equal(d.state, 'blocked_dangerous', JSON.stringify(d));
    assert.equal(d.path, undefined);
    await h.assertNotStored(s, d);
    await until('the flagged file to be gone from the node', async () => find(dir).filter((f) => /helper|\.crx/.test(f)).length === 0 && partials().length === 0, 20_000);
    assertNothingOnNode(d);
    return 'the file type rule built into Chrome; a Safe Browsing verdict is not verified here (Chrome for Testing has no Safe Browsing)';
  });

  for (const [id, what, path, name, magic] of [
    [18, 'PDF shown inline in a tab', '/dl/inline.pdf', 'inline.pdf', '%PDF-'],
    [19, 'Image shown inline', '/dl/inline.png', 'inline.png', PNG_BODY.subarray(0, 8).toString('latin1')],
  ]) {
    await row(id, what, async () => {
      const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
      const tab = (await h.act(s, { type: 'new_tab', url: `${h.site}${path}` })).tab_id;
      let address;
      await until('the tab to show the file', async () => (address = (await h.act(s, { type: 'tabs' })).tabs.find((t) => t.id === tab)?.url) === `${h.site}${path}`, 20_000);
      await sleep(1_000);
      // Chrome shows it: nothing was downloaded.
      assert.deepEqual((await h.poll(s)).downloads.filter((d) => !known.has(d.download_id)), []);
      // `download_url` on the tab's address stores it.
      const started = await h.act(s, { type: 'download_url', url: address });
      const d = await h.nextDownload(s, (x) => x.download_id === started.download_id);
      assert.equal(d.name, name);
      assert.equal(d.rule, 'agent_started');
      const pulled = await stored(d, fx.expected(name));
      assert.equal(pulled.content.head.subarray(0, magic.length).toString('latin1'), magic);
      await h.act(s, { type: 'close_tab', tab_id: tab });
      await h.act(s, { type: 'activate_tab', tab_id: mainTab });
    });
  }

  await row(20, 'Download that needs the session\'s cookies', async () => {
    // Not signed in: the site answers 403 and there is no file.
    const refused = await h.act(s, { type: 'download_url', url: `${h.site}/dl/private?name=too-early.csv` });
    const early = await h.nextDownload(s, (x) => x.download_id === refused.download_id);
    assert.equal(early.state, 'interrupted');
    assert.equal(early.reason, 'server');
    // The session signs in: a cookie no script can read (HttpOnly) and no other site can send (SameSite=Strict).
    const login = (await h.act(s, { type: 'new_tab', url: `${h.site}/dl/login` })).tab_id;
    await until('the sign-in', async () => (await h.evaluate(s, `!!document.getElementById('in')`, login)) === true);
    assert.equal(await h.evaluate(s, 'document.cookie', login), '');
    await h.act(s, { type: 'close_tab', tab_id: login });
    // A link on the page, and `download_url`: both are sent with the cookie.
    await click('#private');
    await stored(await h.nextDownload(s, 'private.csv'), fx.expected('private.csv'));
    const started = await h.act(s, { type: 'download_url', url: `${h.site}/dl/private?name=private-2.csv` });
    await stored(await h.nextDownload(s, (x) => x.download_id === started.download_id), fx.expected('private-2.csv'));
    const hits = fx.hits.filter((x) => x.path === '/dl/private');
    assert.deepEqual(hits.map((x) => x.cookie.includes('hx_session=signed-in')), [false, true, true]);
  });

  await row(21, 'Name with path separators, bidirectional characters, 300 characters', async () => {
    const got = {};
    for (const which of ['separators', 'bidi', 'long', 'unicode']) {
      const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
      await click(`#name-${which}`);
      const d = await h.nextDownload(s, (x) => !known.has(x.download_id));
      got[which] = d.name;
      // One path component, no control or bidirectional character, at most 200 characters; the file is exactly at
      // Hexactra/<session>/<download id>/<name> (the node agent refuses any other path).
      assert.ok(!/[\\/]/.test(d.name) && d.name !== '..' && !d.name.startsWith('.'), JSON.stringify(d.name));
      assert.ok(!/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/.test(d.name), JSON.stringify(d.name));
      assert.ok(d.name.length >= 1 && d.name.length <= 200, `${d.name.length} characters`);
      const pulled = await stored(d, fx.expected(`named:${which}`));
      assert.equal(pulled.name, d.name);
    }
    assert.ok(HOSTILE_NAMES.long.length > 300);
    // Chrome itself turns every separator of the header's name into "_" before the extension is asked: one component.
    assert.match(got.separators, /passwd\.txt$/);
    // The character that would show the name backwards (U+202E) is gone: Chrome writes "_" for it.
    assert.match(got.bidi, /^invoice_?fdp\.exe$/);
    assert.match(got.long, /^(long-name-)+.*\.csv$/);
    // A name that is not ASCII is kept as it is (Chrome runs in a UTF-8 locale on a node).
    assert.equal(got.unicode, HOSTILE_NAMES.unicode);
    // Nothing was written outside the session's directory.
    assert.deepEqual(find(dir).filter((f) => !f.startsWith(join(dir, 'Hexactra', s) + '/')), []);
    return `stored as ${JSON.stringify([got.separators, got.bidi, `${got.long.slice(0, 20)}… (${got.long.length} characters)`, got.unicode])}`;
  });

  await row(22, 'No name and no extension in the response', async () => {
    const known = new Set((await h.poll(s)).downloads.map((d) => d.download_id));
    await click('#noname');
    const d = await h.nextDownload(s, (x) => !known.has(x.download_id));
    assert.equal(d.name, 'file');
    const pulled = await stored(d, fx.expected('noname'));
    assert.equal(pulled.name, 'file');
    // The type is in the bytes (a PNG here), which is what the console reads it from.
    assert.deepEqual(pulled.content.head.subarray(0, 8), PNG_BODY.subarray(0, 8));
    return `stored as "file"; the response's type was ${JSON.stringify(pulled.mime_hint)}, the bytes are a PNG`;
  });

  await row(23, 'Wrong Content-Type (HTML served as PDF)', async () => {
    await click('#wrongtype');
    const d = await h.nextDownload(s, 'report.pdf');
    assert.equal(d.mime, 'application/pdf');
    const pulled = await stored(d, fx.expected('report.pdf'));
    // The node passes on what the site claimed, as a hint, and the bytes as they are: an HTML page.
    assert.equal(pulled.mime_hint, 'application/pdf');
    assert.equal(pulled.content.head.subarray(0, 15).toString(), '<!doctype html>');
    assert.equal(pulled.content.sha256, sha256(HTML_AS_PDF_BODY));
    return 'stored; the hint says application/pdf and the bytes are HTML (the console sniffs the type and records the mismatch)';
  });

  await row(25, 'Agent navigates away while downloading', async () => {
    await click('#slow-nav');
    await until('the download to be reported in progress', async () => (await h.poll(s)).downloads.some((d) => d.name === 'slow-nav.bin' && d.state === 'in_progress'), 15_000);
    await h.act(s, { type: 'navigate', url: `${h.site}/files/other.html`, tab_id: mainTab });
    assert.equal(await h.evaluate(s, `!!document.getElementById('elsewhere')`, mainTab), true);
    assert.ok((await h.poll(s)).downloads.some((d) => d.name === 'slow-nav.bin' && d.state === 'in_progress'), 'the download ended with the page');
    const d = await h.nextDownload(s, 'slow-nav.bin', { timeoutMs: 40_000 });
    await stored(d, fx.expected('slow-nav.bin'));
    await open();
  });

  await row(26, 'Tab closed while downloading', async () => {
    const tab = (await h.act(s, { type: 'new_tab', url: page })).tab_id;
    await until('the tab', async () => (await h.evaluate(s, `document.readyState === 'complete'`, tab)) === true);
    await click('#slow-close', tab);
    await until('the download to be reported in progress', async () => (await h.poll(s)).downloads.some((d) => d.name === 'slow-close.bin' && d.state === 'in_progress'), 15_000);
    await h.act(s, { type: 'close_tab', tab_id: tab });
    await h.act(s, { type: 'activate_tab', tab_id: mainTab });
    // Never lost silently: it ends as a file or as a typed failure, and the session is told which.
    const d = await h.nextDownload(s, 'slow-close.bin', { timeoutMs: 40_000 });
    assert.ok(d.state === 'complete' || d.state === 'interrupted', JSON.stringify(d));
    if (d.state === 'complete') await stored(d, fx.expected('slow-close.bin'));
    else await h.assertNotStored(s, d);
    return d.state === 'complete' ? 'Chrome finished the download after the tab closed: stored' : `interrupted (${d.reason}, ${d.error})`;
  });

  await h.row('end', 'the session ends: nothing it downloaded is left on the node', async () => {
    const left = (await h.poll(s)).downloads;
    assert.ok(left.every((d) => d.state !== 'in_progress'), JSON.stringify(left.filter((d) => d.state === 'in_progress')));
    await h.endSession(s);
    await until('the session\'s download directory to be removed', async () => !existsSync(join(dir, 'Hexactra', s)), 30_000);
    await until('no partial file to be left', async () => partials().length === 0, 15_000);
    assert.deepEqual(find(dir), []);
    assert.deepEqual(h.spooled(), [], 'a transfer was left in the store');
    // No download's name is in a log.
    for (const name of ['statement.csv', 'signed.pdf', 'private.csv', 'archive.zip']) {
      for (const [who, log] of Object.entries(h.logs)) assert.ok(!log.includes(name), `the file name ${name} is in the ${who} log`);
    }
  });
  await node.stop();

  // =====================================================================================================================
  // An attended node: a person's own Chrome.
  if (!only || ['27', '9b', '1b'].some((r) => only.has(r))) {
    const own = await h.startAttendedNode({ name: 'download-e2e-attended' });
    const mine = own.personDownloads;
    const a = await own.session();
    // A tab of the session's own: the tab in front is the person's.
    const tab = (await h.act(a, { type: 'new_tab', url: page })).tab_id;
    await until('the page', async () => (await h.evaluate(a, `document.readyState === 'complete'`, tab)) === true);
    const clickA = async (selector) => {
      await h.act(a, { type: 'activate_tab', tab_id: tab });
      await h.act(a, { type: 'click', selector, tab_id: tab });
    };

    await row('1b', 'Attended node: a link\'s file goes to Hexactra/ in the person\'s own Downloads, and is stored', async () => {
      await clickA('#attachment');
      const d = await h.nextDownload(a, 'statement.csv');
      assert.equal(d.rule, 'request_tab');
      await h.assertStored(a, d, fx.expected('statement.csv'), { downloadsDir: mine });
      // Pulled: the entry left the person's download list too.
      assert.ok(!(await own.inServiceWorker(`chrome.downloads.search({}).then((all) => all.map((d) => d.id))`)).includes(d.download_id));
    });

    await row(27, 'Person\'s own download in attended mode during a run', async () => {
      // While the session works, the person downloads in a tab of their own: once from a link, once a file a page
      // makes (on the very page the session also has open).
      await clickA('#slow-nav');
      await until('the session\'s own download to be in progress', async () => (await h.poll(a)).downloads.some((d) => d.name === 'slow-nav.bin' && d.state === 'in_progress'), 15_000);
      await own.personOpens(`${h.site}/dl/attachment?name=personal.csv`);
      const personal = join(mine, 'personal.csv');
      await until('the person\'s download to land in their own folder', async () => existsSync(personal) && sha256(readFileSync(personal)) === fx.expected('personal.csv').sha256, 30_000);
      const theirTab = await own.personOpens(page);
      await until('the person\'s tab', async () => (await theirTab.evaluate(`document.readyState === 'complete' && typeof save === 'function'`)) === true);
      await theirTab.evaluate(`document.getElementById('blob').click(); 1`);
      const personalBlob = join(mine, 'blob.csv');
      await until('the person\'s export to land in their own folder', async () => existsSync(personalBlob), 30_000);
      assert.equal(readFileSync(personalBlob, 'utf8'), 'made,by,script\n');
      // Untouched: where Chrome put them, under their own names, still in the person's download list.
      const history = await own.inServiceWorker(`chrome.downloads.search({}).then((all) => all.map((d) => ({ id: d.id, filename: d.filename, state: d.state })))`);
      const theirs = history.filter((x) => x.filename === personal || x.filename === personalBlob);
      assert.deepEqual(theirs.map((x) => x.state), ['complete', 'complete']);
      // Not the session's: never reported, never announced, cannot be pulled, never stored.
      const polled = await h.poll(a);
      for (const t of theirs) {
        assert.ok(!polled.downloads.some((d) => d.download_id === t.id));
        assert.ok(!(h.announced.get(a) ?? []).some((d) => d.download_id === t.id));
        assert.match((await h.run(a, { type: 'download_pull', download_id: t.id })).error, /^DOWNLOAD_NOT_FOUND: /);
      }
      const registry = await own.inServiceWorker(`chrome.storage.session.get('hexactra_downloads').then((v) => v.hexactra_downloads)`);
      for (const t of theirs) {
        // Nothing is kept about it but "not a session's": no name, no address, no path.
        const kept = registry.items[String(t.id)];
        assert.deepEqual([kept.sessionId, kept.rule, kept.name, kept.path, kept.originDomain, kept.mime], [null, null, '', null, null, '']);
      }
      assert.equal(polled.unattributed_total, 0, 'a person\'s download was cancelled');
      // The session's own download was not disturbed either.
      await h.assertStored(a, await h.nextDownload(a, 'slow-nav.bin', { timeoutMs: 40_000 }), fx.expected('slow-nav.bin'), { downloadsDir: mine });
      // And with the person's tab on the same page, a page-made file in the session's tab cannot be told from the
      // person's: it is left alone, in the person's folder, and not reported.
      await clickA('#blob');
      await until('the second export', async () => find(mine).filter((f) => /\/blob( \(1\))?\.csv$/.test(f)).length === 2, 20_000);
      assert.ok(!(await h.poll(a)).downloads.some((d) => d.name === 'blob.csv'));
      // The session ends: the person's files are still theirs.
      await fetch(`http://127.0.0.1:${readFileSync(join(own.userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim()}/json/close/${theirTab.id}`).catch(() => undefined);
      return 'a link\'s file and a page-made file in the person\'s own tab stayed in their Downloads, unreported and unstored';
    });

    await row('9b', 'One click starts three files (attended): Chrome asks the person before the second', async () => {
      const known = new Set((await h.poll(a)).downloads.map((d) => d.download_id));
      await clickA('#multi');
      await h.nextDownloads(a, (d) => !known.has(d.download_id) && /^multi-\d\.csv$/.test(d.name), { count: 1 });
      await sleep(4_000);
      const got = (await h.poll(a)).downloads.filter((d) => !known.has(d.download_id) && /^multi-\d\.csv$/.test(d.name));
      assert.ok(got.length === 1 || got.length === 3, `${got.length} of three files`);
      for (const d of got) await h.assertStored(a, d, fx.expected(d.name), { downloadsDir: mine });
      return got.length === 3
        ? 'all three stored'
        : `the first only (${got[0].name}): Chrome holds the other two behind its own "download multiple files" prompt, which raises no event; a person\'s Chrome is not changed (documented limit of attended mode, #1162)`;
    });

    await h.row('end-b', 'the attended session ends: its files go, the person\'s stay', async () => {
      await h.run(a, { type: 'close_tab', tab_id: tab });
      await h.endSession(a);
      await until('the session\'s directory to go', async () => !existsSync(join(mine, 'Hexactra', a)), 30_000);
      if (existsSync(join(mine, 'personal.csv'))) assert.equal(sha256(readFileSync(join(mine, 'personal.csv'))), fx.expected('personal.csv').sha256);
    });
    await own.stop();
  }

  // Rows this machine cannot produce.
  h.notVerified('17b', 'File flagged by a Safe Browsing verdict (url, content, uncommon, host, unwanted)', 'Chrome for Testing has no Safe Browsing key; the extension treats every `danger` other than safe/accepted alike (unit test "download matrix"), and a real node checks it in #1162');
} catch (e) {
  h.fail(e);
}

process.exit(await h.finish());
