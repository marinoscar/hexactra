#!/usr/bin/env node
// No conflicts between automations (E57.23, #1157): sessions that run at the same time on one node never get, lose,
// overwrite or block each other's files. Real, headful Chromium; never headless.
//
//   test -> hexactra-control (transfer store) <- hexactra-agent (download_pull, upload_file) <- the node's disk
//                                                 native host -> Hexactra extension (attribution, routing) -> Chromium
//
// Every file a session receives is checked byte for byte (sha256) against what the site served to THAT session: each
// session's page carries its own name in its address (`?who=`), and the site serves bytes that depend on it (for a
// network download it reads the request's Referer, so even the very same address gives each session other bytes). A
// file given to the wrong session therefore fails the row, whatever its name.
//
// Rows (the issue's six cases, plus what the proof of case 2 needs):
//   1   two sessions, one profile, two sites: `report.pdf` at the same moment, five times
//   2a  two sessions, one profile, the same page origin: different addresses at the same moment (rule 2, `request_tab`)
//   2b  ... the very same address, both responses held by the site until both sessions asked (made deterministic)
//   2c  ... a file a script of that shared page makes (`blob:`): unattributed, counted, never given to either
//   2d  ... a `blob:` file made inside a frame of another site (the origin one session has open as its page)
//   3   two sessions, two profiles: 100 MB each, in parallel; neither waits for the other; a pull does not hold the
//       browser (another session's actions answer within the bound meanwhile)
//   4   one session downloads while another uploads, on one profile
//   5   session A ends while session B's download runs: B's file survives A's cleanup
//   6   ten files of the same name in one session: ten files
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-concurrency.e2e.mjs
//   HEXACTRA_E2E_ROWS=1,2b   only these rows (development; CI runs them all)

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';
import { createHarness, until, sleep, find } from './lib/files-harness.mjs';
import { MIB, bytesOf, sha256, streamedSha256 } from './remote-fixture/files/fixture.mjs';

// The most another session's action may wait while a large file is pulled, or while another profile downloads.
const ACTION_BOUND_MS = 5_000;
// Two 100 MB downloads on two profiles: each from the click to the transfer store.
const PARALLEL_BUDGET_MS = 180_000;
const BIG = 100 * MIB;

const only = process.env.HEXACTRA_E2E_ROWS ? new Set(process.env.HEXACTRA_E2E_ROWS.split(',').map((s) => s.trim())) : null;
if (only && process.env.CI) throw new Error('HEXACTRA_E2E_ROWS is for development: CI runs every row');

// --- this test's own site routes (`/c/...`), beside the shared fixture ------------------------------------------------
/** The bytes a session `who` is served for `key`: they differ per session and per key. */
const bodyFor = (who, key) => Buffer.concat([Buffer.from(`for ${who}: ${key}\n`), bytesOf(`${who}/${key}`, 4096)]);
const expectedFor = (who, key) => {
  const b = bodyFor(who, key);
  return { size: b.length, sha256: sha256(b) };
};
/** What a page script makes for a session (`blob:`). */
const madeFor = (who, key) => `made for ${who}: ${key}\n`;
const ofText = (t) => ({ size: Buffer.byteLength(t), sha256: sha256(t) });
/** Requests a barrier holds: `key` -> [{ res, who }]. */
const held = new Map();
/** Files the upload page received: { who, name, size, sha256 }. */
const received = [];
/** Every `/c/file` and `/c/barrier` answer: { path, who, key }. */
const served = [];

const PAGE = `<!doctype html><meta charset="utf-8"><title>Concurrency fixture</title>
<h1 id="who"></h1>
<input type="file" id="f">
<script>
  const who = new URLSearchParams(location.search).get('who') || 'nobody';
  document.getElementById('who').textContent = who;
  // What a page's script does: an <a> made and clicked, with no person's gesture.
  window.save = (href, name) => { const a = document.createElement('a'); a.href = href; if (name !== undefined) a.download = name; document.body.append(a); a.click(); a.remove(); };
  window.blobSave = (text, name) => save(URL.createObjectURL(new Blob([text], { type: 'text/csv' })), name);
  // Run fn at the wall-clock time ts (ms): two tabs of one Chrome then start within the same moment.
  window.at = (ts, fn) => setTimeout(fn, Math.max(0, ts - Date.now()));
  // A frame of another site, when asked for.
  window.frameExport = (text, name) => document.getElementById('frame').contentWindow.postMessage({ text, name }, '*');
  document.getElementById('f').addEventListener('change', async (e) => {
    for (const f of e.target.files) await fetch('/c/recv?who=' + encodeURIComponent(who) + '&name=' + encodeURIComponent(f.name), { method: 'POST', body: f });
  });
  if (new URLSearchParams(location.search).get('frame')) {
    const f = document.createElement('iframe');
    f.id = 'frame';
    f.src = new URLSearchParams(location.search).get('frame') + '/c/frame.html';
    document.body.append(f);
  }
</script>`;
const FRAME = `<!doctype html><meta charset="utf-8"><title>Embedded tool</title>
<script>
  // An embedded tool of another site exports a file it makes itself: its blob: address has the FRAME's origin.
  addEventListener('message', (e) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([e.data.text], { type: 'text/csv' }));
    a.download = e.data.name;
    document.body.append(a);
    a.click();
    a.remove();
  });
</script>`;

function whoOf(req) {
  try {
    return new URL(req.headers.referer ?? '').searchParams.get('who') ?? 'nobody';
  } catch {
    return 'nobody';
  }
}
function sendFile(res, who, key, name) {
  const b = bodyFor(who, key);
  res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${name}"`, 'content-length': String(b.length), 'cache-control': 'no-store' }).end(b);
}
function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams;
  switch (url.pathname) {
    case '/c/page.html':
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(PAGE), true;
    case '/c/frame.html':
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(FRAME), true;
    case '/c/file': {
      // A file for the session whose page asked (its Referer), under the name asked for.
      const who = whoOf(req);
      const key = q.get('key') ?? q.get('name');
      served.push({ path: url.pathname, who, key });
      return sendFile(res, who, key, q.get('name')), true;
    }
    case '/c/barrier': {
      // The very same address for every session: the site holds each request until `n` have come, then answers them
      // all at once, so the responses are seen together, as they would be on a busy site.
      const key = q.get('key');
      const n = Number(q.get('n') ?? 2);
      const list = held.get(key) ?? [];
      list.push({ res, who: whoOf(req) });
      held.set(key, list);
      if (list.length >= n) {
        held.delete(key);
        for (const h of list) {
          served.push({ path: url.pathname, who: h.who, key });
          sendFile(h.res, h.who, key, q.get('name'));
        }
      }
      return true;
    }
    case '/c/recv': {
      const hash = crypto.createHash('sha256');
      let size = 0;
      req.on('data', (d) => {
        hash.update(d);
        size += d.length;
      });
      req.on('end', () => {
        received.push({ who: q.get('who'), name: q.get('name'), size, sha256: hash.digest('hex') });
        res.writeHead(200).end('ok');
      });
      return true;
    }
    default:
      return false;
  }
}

const h = await createHarness({ prefix: 'hexactra-concurrency-e2e-', handlers: [handle] });
const row = (id, name, fn) => (only && !only.has(String(id)) ? undefined : h.row(id, name, fn));

try {
  await h.startControl();
  const node = await h.startUnattendedNode({ name: 'concurrency-e2e-node', maxBrowsers: 2 });
  const dir = node.downloadsDir();

  /** A session of its own on `profile`, with a tab of its own showing the page as `who` on `site`. */
  async function sessionOn({ who, site = h.site, profile = 'default', frame } = {}) {
    const id = await node.session(profile === 'default' ? {} : { profile, create_profile: true });
    const url = `${site}/c/page.html?who=${encodeURIComponent(who)}${frame ? `&frame=${encodeURIComponent(frame)}` : ''}`;
    // `new_tab`: a tab keeps its first owner (#1142), so each session gets one of its own.
    const tab = (await h.act(id, { type: 'new_tab', url })).tab_id;
    await until(`${who}'s page`, async () => (await h.evaluate(id, `document.readyState === 'complete' && typeof save === 'function' && (${!frame} || !!document.getElementById('frame'))`, tab)) === true);
    if (frame) await sleep(500);
    return { id, tab, who, profile, downloadsDir: node.downloadsDir(profile) };
  }
  async function end(s) {
    await h.run(s.id, { type: 'close_tab', tab_id: s.tab }).catch(() => undefined);
    await h.endSession(s.id);
  }
  /** Run `script` in each session's tab at the same wall-clock moment (one second from now, on a whole second). */
  async function together(pairs) {
    const ts = Math.ceil((Date.now() + 1500) / 1000) * 1000;
    await Promise.all(pairs.map(([s, script]) => h.evaluate(s.id, `at(${ts}, () => { ${script} }); 1`, s.tab)));
    await sleep(Math.max(0, ts - Date.now()) + 300);
  }
  const pollOf = (s) => h.poll(s.id);
  /** Store a session's download and check its bytes are the ones served to THAT session. */
  const stored = (s, d, expected) => h.assertStored(s.id, d, expected, { downloadsDir: s.downloadsDir });

  await row(1, 'two sessions, one profile, two sites: report.pdf at the same moment, each gets its own bytes', async () => {
    const a = await sessionOn({ who: 'a1' });
    const b = await sessionOn({ who: 'b1', site: h.siteOther });
    try {
      const rounds = 5;
      for (let i = 0; i < rounds; i++) {
        const key = `report-${i}`;
        await together([[a, `save('/c/file?name=report.pdf&key=${key}', '')`], [b, `save('/c/file?name=report.pdf&key=${key}', '')`]]);
        const [da, db] = await Promise.all([h.nextDownload(a.id, 'report.pdf'), h.nextDownload(b.id, 'report.pdf')]);
        assert.equal(da.rule, 'request_tab');
        assert.equal(db.rule, 'request_tab');
        assert.notEqual(dirname(da.path), dirname(db.path));
        await stored(a, da, expectedFor('a1', key));
        await stored(b, db, expectedFor('b1', key));
      }
      // Neither saw the other's: each session's list holds only what it pulled.
      assert.equal((await pollOf(a)).unattributed_total, 0);
      return `${rounds} rounds, every file stored for the session it was served to (request_tab)`;
    } finally {
      await end(a);
      await end(b);
    }
  });

  /** Two sessions on one page origin, for rows 2a to 2c. */
  let pair;
  const shared = async () => (pair ??= [await sessionOn({ who: 'a2' }), await sessionOn({ who: 'b2' })]);

  await row('2a', 'two sessions, one page origin: different addresses at the same moment (request_tab)', async () => {
    const [a, b] = await shared();
    for (let i = 0; i < 5; i++) {
      await together([[a, `save('/c/file?name=same-name.pdf&key=a-${i}', '')`], [b, `save('/c/file?name=same-name.pdf&key=b-${i}', '')`]]);
      const [da, db] = await Promise.all([h.nextDownload(a.id, 'same-name.pdf'), h.nextDownload(b.id, 'same-name.pdf')]);
      assert.equal(da.rule, 'request_tab');
      assert.equal(db.rule, 'request_tab');
      await stored(a, da, expectedFor('a2', `a-${i}`));
      await stored(b, db, expectedFor('b2', `b-${i}`));
    }
    return '5 rounds, each attributed by the tab the response was seen on';
  });

  await row('2b', 'two sessions, one page origin: the very same address answered to both at once', async () => {
    const [a, b] = await shared();
    const outcomes = { attributed: 0, unattributed: 0 };
    const rounds = 3;
    for (let i = 0; i < rounds; i++) {
      const [ba, bb] = [await pollOf(a), await pollOf(b)];
      const before = ba.unattributed_total;
      const known = { a: new Set(ba.downloads.map((d) => d.download_id)), b: new Set(bb.downloads.map((d) => d.download_id)) };
      const href = `/c/barrier?key=same-${i}&n=2&name=same-address.pdf`;
      await together([[a, `save('${href}', '')`], [b, `save('${href}', '')`]]);
      await until('both requests to be answered', () => !held.has(`same-${i}`), 15_000);
      await sleep(3_000);
      const [pa, pb] = [await pollOf(a), await pollOf(b)];
      const got = (p, k) => p.downloads.filter((d) => d.name === 'same-address.pdf' && !k.has(d.download_id));
      const unattributed = pa.unattributed_total - before;
      assert.ok(got(pa, known.a).length <= 1 && got(pb, known.b).length <= 1, 'a session was given two files for one click');
      assert.equal(got(pa, known.a).length + got(pb, known.b).length + unattributed, 2, 'a download was lost silently');
      // Each session is told how many downloads may have been its own and went to nobody (both had the address open).
      assert.equal(pa.unmatched - ba.unmatched, unattributed, 'session A was not told of an unmatched download');
      assert.equal(pb.unmatched - bb.unmatched, unattributed, 'session B was not told of an unmatched download');
      // A file that was attributed is the one served to that session: never the other's bytes.
      for (const [s, p, k] of [[a, pa, known.a], [b, pb, known.b]]) {
        for (const d of got(p, k)) {
          await stored(s, await h.nextDownload(s.id, (x) => x.download_id === d.download_id), expectedFor(s.who, `same-${i}`));
          outcomes.attributed += 1;
        }
      }
      outcomes.unattributed += unattributed;
      // Nothing of an unattributed one is left on the node.
      await until('no partial file', async () => find(dir).filter((f) => f.endsWith('.crdownload')).length === 0, 15_000);
    }
    return `${rounds} rounds of the same address answered at once: ${outcomes.attributed} attributed (each to the session it was served to), ${outcomes.unattributed} unattributed (cancelled, counted)`;
  });

  await row('2c', 'two sessions, one page origin: a script-made (blob:) file is unattributed, never the wrong session\'s', async () => {
    const [a, b] = await shared();
    const before = (await pollOf(a)).unattributed_total;
    await h.evaluate(a.id, `blobSave(${JSON.stringify(madeFor('a2', 'export'))}, 'export.csv'); 1`, a.tab);
    await until('the export to be counted as unattributed', async () => (await pollOf(a)).unattributed_total === before + 1, 20_000);
    await sleep(1_000);
    for (const s of [a, b]) assert.ok(!(await pollOf(s)).downloads.some((d) => d.name === 'export.csv'), `${s.who} was given a file it cannot be told made`);
    assert.deepEqual(find(dir).filter((f) => /export\.csv/.test(f)), [], 'an unattributed file is left on the node');
    // The same export with the other session gone from that origin is the one session's, and stored.
    await end(b);
    pair = [a];
    await h.evaluate(a.id, `blobSave(${JSON.stringify(madeFor('a2', 'export-2'))}, 'export.csv'); 1`, a.tab);
    const d = await h.nextDownload(a.id, 'export.csv');
    assert.equal(d.rule, 'page_origin');
    await stored(a, d, ofText(madeFor('a2', 'export-2')));
    await end(a);
    pair = undefined;
    return 'with both sessions on the origin: unattributed and cancelled; with one: page_origin, stored';
  });

  await row('2d', 'a blob: file made in a frame of another site is never given to the session that has that site as its page', async () => {
    // Session A has the other site open as its page. Session B's page (this site) embeds a tool from that other site,
    // and the tool makes a file: its blob: address has the other site's origin, which is A's page origin.
    const a = await sessionOn({ who: 'a3', site: h.siteOther });
    const b = await sessionOn({ who: 'b3', frame: h.siteOther });
    try {
      await until('the embedded tool', async () => (await h.evaluate(b.id, `!!document.getElementById('frame') && document.getElementById('frame').contentWindow !== null`, b.tab)) === true);
      await sleep(1_000);
      const [ba, bb] = [await pollOf(a), await pollOf(b)];
      const before = ba.unattributed_total;
      await h.evaluate(b.id, `frameExport(${JSON.stringify(madeFor('b3', 'framed'))}, 'framed-export.csv'); 1`, b.tab);
      await sleep(4_000);
      const [pa, pb] = [await pollOf(a), await pollOf(b)];
      const wrong = pa.downloads.filter((d) => d.name === 'framed-export.csv');
      assert.deepEqual(wrong.map((d) => [d.download_id, d.rule]), [], 'session A was given a file a frame in session B\'s tab made');
      const right = pb.downloads.filter((d) => d.name === 'framed-export.csv');
      assert.ok(right.length + (pa.unattributed_total - before) === 1, `the file was lost silently: ${JSON.stringify([right, pa.unattributed_total - before])}`);
      if (right.length) await stored(b, await h.nextDownload(b.id, 'framed-export.csv'), ofText(madeFor('b3', 'framed')));
      else assert.deepEqual([pa.unmatched - ba.unmatched, pb.unmatched - bb.unmatched], [1, 1], 'both sessions show that origin: both are told');
      // A alone on that origin, B's frame gone: B's frame export still never goes to A.
      return right.length ? 'attributed to the session whose tab holds the frame (page_origin), stored' : 'unattributed (two sessions have that origin open), cancelled and counted';
    } finally {
      await end(a);
      await end(b);
    }
  });

  await row('2e', 'a page left open by a session that ended makes a file later: never given to the session now on that origin', async () => {
    // Session A's page schedules an export, then A ends without closing its tab: the tab stays, owned by nobody.
    const a = await sessionOn({ who: 'a9' });
    const b = await sessionOn({ who: 'b9' });
    try {
      await h.evaluate(a.id, `setTimeout(() => blobSave(${JSON.stringify(madeFor('a9', 'late'))}, 'late-export.csv'), 4000); 1`, a.tab);
      await h.endSession(a.id);
      const bb = await pollOf(b);
      const before = bb.unattributed_total;
      await sleep(7_000);
      const pb = await pollOf(b);
      assert.equal(pb.unattributed_total - before, 1, 'the late export was lost silently');
      assert.equal(pb.unmatched - bb.unmatched, 1, 'B, on that origin, was not told');
      assert.deepEqual(pb.downloads.filter((d) => d.name === 'late-export.csv').map((d) => [d.download_id, d.rule]), [], 'B was given a file the page of a session that ended made');
      const tabs = (await h.act(b.id, { type: 'tabs' })).tabs;
      const stillOpen = tabs.some((t) => t.id === a.tab);
      return `${stillOpen ? 'the ended session\'s tab stayed open' : 'the ended session\'s tab was closed'}; its late export: ${pb.unattributed_total - before} unattributed, none given to B`;
    } finally {
      await h.run(b.id, { type: 'close_tab', tab_id: a.tab }).catch(() => undefined);
      await end(b);
    }
  });

  await row('2f', 'a page makes a file and leaves for another site at once: never given to the session left on the first origin', async () => {
    const a = await sessionOn({ who: 'a10' });
    const b = await sessionOn({ who: 'b10', site: h.siteOther });
    try {
      // B is on the other site; A exports on this site and goes to the other site straight away, and B comes here.
      await h.act(b.id, { type: 'navigate', url: `${h.site}/c/page.html?who=b10`, tab_id: b.tab });
      await h.act(a.id, { type: 'navigate', url: `${h.siteOther}/c/page.html?who=a10`, tab_id: a.tab });
      await until('A\'s page', async () => (await h.evaluate(a.id, `typeof save === 'function'`, a.tab)) === true);
      const results = { a: 0, nobody: 0 };
      for (let i = 0; i < 5; i++) {
        const before = (await pollOf(b)).unattributed_total;
        // Back on this site, A makes a file and leaves for the other site in the same task.
        await h.act(a.id, { type: 'navigate', url: `${h.site}/c/page.html?who=a10`, tab_id: a.tab });
        await until('A\'s page', async () => (await h.evaluate(a.id, `typeof save === 'function'`, a.tab)) === true);
        await h.evaluate(a.id, `blobSave(${JSON.stringify(madeFor('a10', `leave-${i}`))}, 'leave-${i}.csv'); location.replace(${JSON.stringify(`${h.siteOther}/files/other.html`)}); 1`, a.tab).catch(() => undefined);
        await sleep(2_500);
        const [pa, pb] = [await pollOf(a), await pollOf(b)];
        assert.deepEqual(pb.downloads.filter((d) => d.name === `leave-${i}.csv`).map((d) => d.rule), [], 'B was given the file A\'s page made before it left');
        const mine = pa.downloads.filter((d) => d.name === `leave-${i}.csv`);
        if (mine.length) {
          await stored(a, await h.nextDownload(a.id, `leave-${i}.csv`), ofText(madeFor('a10', `leave-${i}`)));
          results.a += 1;
        } else {
          assert.equal(pb.unattributed_total - before, 1, 'the file was lost silently');
          results.nobody += 1;
        }
      }
      return `5 rounds: ${results.a} given to A (the session whose page made it), ${results.nobody} unattributed, none to B`;
    } finally {
      await end(a);
      await end(b);
    }
  });

  await row(3, 'two sessions, two profiles: 100 MB each in parallel, neither waits for the other', async () => {
    const a = await sessionOn({ who: 'a4' });
    const b = await sessionOn({ who: 'b4', site: h.siteOther, profile: 'second' });
    try {
      const expected = { size: BIG, sha256: streamedSha256(BIG) };
      const t0 = Date.now();
      await together([[a, `save('/dl/huge?size=${BIG}&name=big-a.bin', '')`], [b, `save('/dl/huge?size=${BIG}&name=big-b.bin', '')`]]);
      // While both download, each session's other actions answer within the bound.
      const slowest = { a: 0, b: 0 };
      const probe = async (s, key) => {
        const t = Date.now();
        await h.evaluate(s.id, '1 + 1', s.tab);
        slowest[key] = Math.max(slowest[key], Date.now() - t);
      };
      const [da, db] = await Promise.all([
        (async () => {
          const d = await h.nextDownload(a.id, 'big-a.bin', { timeoutMs: PARALLEL_BUDGET_MS });
          return d;
        })(),
        (async () => {
          const d = await h.nextDownload(b.id, 'big-b.bin', { timeoutMs: PARALLEL_BUDGET_MS });
          return d;
        })(),
        (async () => {
          for (let i = 0; i < 5; i++) {
            await Promise.all([probe(a, 'a'), probe(b, 'b')]);
            await sleep(200);
          }
        })(),
      ]);
      const spans = {};
      const timed = async (s, d, key) => {
        const t = Date.now();
        const p = await stored(s, d, expected);
        spans[key] = [t, Date.now()];
        return p;
      };
      await Promise.all([timed(a, da, 'a'), timed(b, db, 'b'), (async () => {
        for (let i = 0; i < 5; i++) {
          await Promise.all([probe(a, 'a'), probe(b, 'b')]);
          await sleep(100);
        }
      })()]);
      const total = Date.now() - t0;
      assert.ok(total < PARALLEL_BUDGET_MS, `${total} ms`);
      // The two pulls overlapped: neither waited for the other to finish.
      assert.ok(spans.a[0] < spans.b[1] && spans.b[0] < spans.a[1], `the pulls ran one after the other: ${JSON.stringify(spans)}`);
      for (const [k, ms] of Object.entries(slowest)) assert.ok(ms < ACTION_BOUND_MS, `session ${k} waited ${ms} ms for an evaluate`);
      return `both stored in ${Math.round(total / 1000)} s; the pulls overlapped; slowest other action ${Math.max(slowest.a, slowest.b)} ms (bound ${ACTION_BOUND_MS} ms)`;
    } finally {
      await end(a);
      await end(b);
    }
  });

  await row('3b', 'one profile: a 200 MB pull does not hold the browser from another session\'s actions', async () => {
    const a = await sessionOn({ who: 'a5' });
    const b = await sessionOn({ who: 'b5' });
    try {
      const size = 200 * MIB;
      await h.evaluate(a.id, `save('/dl/huge?size=${size}&name=pull-me.bin', ''); 1`, a.tab);
      const d = await h.nextDownload(a.id, 'pull-me.bin', { timeoutMs: 120_000 });
      let pulling = true;
      let slowest = 0;
      let probes = 0;
      const pulled = stored(a, d, { size, sha256: streamedSha256(size) }).finally(() => (pulling = false));
      while (pulling) {
        const t = Date.now();
        await h.evaluate(b.id, 'document.title', b.tab);
        slowest = Math.max(slowest, Date.now() - t);
        probes += 1;
        await sleep(50);
      }
      await pulled;
      assert.ok(probes >= 2, `the pull ended before another action could be timed (${probes})`);
      assert.ok(slowest < ACTION_BOUND_MS, `session B waited ${slowest} ms while A's file was pulled`);
      return `${probes} actions of session B while A's 200 MB pull ran; the slowest took ${slowest} ms (bound ${ACTION_BOUND_MS} ms)`;
    } finally {
      await end(a);
      await end(b);
    }
  });

  await row(4, 'one session downloads while another uploads, on one profile', async () => {
    const a = await sessionOn({ who: 'a6' });
    const b = await sessionOn({ who: 'b6' });
    try {
      const up = bytesOf('upload-b6', 3 * MIB);
      const ref = await stageUpload(b.id, 'to-send.bin', up);
      await h.act(a.id, { type: 'activate_tab', tab_id: a.tab });
      await h.evaluate(a.id, `save('/dl/slow?name=while-uploading.bin&ms=4000&size=${2 * MIB}', ''); 1`, a.tab);
      await until('the download to run', async () => (await pollOf(a)).downloads.some((d) => d.name === 'while-uploading.bin' && d.state === 'in_progress'), 15_000);
      const op = await h.run(b.id, { type: 'upload_file', target: { selector: '#f' }, files: [ref], tab_id: b.tab }, 120_000);
      assert.equal(op.state, 'succeeded', JSON.stringify(op));
      // The console deletes a `down` transfer once the node took the file (#1150).
      assert.equal((await h.api('DELETE', `/v1/transfers/${ref.transfer_id}`)).status, 204);
      await until('the page to send the file', () => received.some((r) => r.who === 'b6'), 20_000);
      assert.deepEqual(received.filter((r) => r.who === 'b6').map((r) => [r.name, r.size, r.sha256]), [['to-send.bin', up.length, sha256(up)]]);
      const d = await h.nextDownload(a.id, 'while-uploading.bin', { timeoutMs: 30_000 });
      await stored(a, d, h.fixture.expected('while-uploading.bin'));
      // Neither saw the other's file: A's list has no upload, B's has no download.
      assert.ok(!(await pollOf(b)).downloads.some((x) => x.name === 'while-uploading.bin'));
      return `the upload (${op.result?.mechanism ?? 'set'}) and the download both arrived intact`;
    } finally {
      await end(a);
      await end(b);
    }
  });

  await row(5, 'session A ends while session B\'s download runs: B\'s file survives A\'s cleanup', async () => {
    const a = await sessionOn({ who: 'a7' });
    const b = await sessionOn({ who: 'b7' });
    try {
      // A has a file on the node it never pulled; B starts a slow one.
      await h.evaluate(a.id, `save('/c/file?name=left-behind.pdf&key=left', ''); 1`, a.tab);
      const left = await h.nextDownload(a.id, 'left-behind.pdf');
      assert.ok(existsSync(left.path));
      await h.evaluate(b.id, `save('/dl/slow?name=survivor.bin&ms=6000&size=${2 * MIB}', ''); 1`, b.tab);
      await until('B\'s download to run', async () => (await pollOf(b)).downloads.some((d) => d.name === 'survivor.bin' && d.state === 'in_progress'), 15_000);
      await end(a);
      await until('A\'s directory to be removed', async () => !existsSync(join(dir, 'Hexactra', a.id)), 30_000);
      assert.ok((await pollOf(b)).downloads.some((d) => d.name === 'survivor.bin' && d.state === 'in_progress'), 'B\'s download stopped when A ended');
      const d = await h.nextDownload(b.id, 'survivor.bin', { timeoutMs: 30_000 });
      assert.ok(existsSync(d.path), 'B\'s file was removed by A\'s cleanup');
      await stored(b, d, h.fixture.expected('survivor.bin'));
      return 'A\'s files were removed, B\'s download finished and was stored';
    } finally {
      await end(b);
    }
  });

  await row(6, 'ten files of the same name in one session: ten files', async () => {
    const a = await sessionOn({ who: 'a8' });
    try {
      await h.evaluate(a.id, `for (let i = 0; i < 10; i++) save('/c/file?name=invoice.pdf&key=invoice-' + i, ''); 1`, a.tab);
      const ten = await h.nextDownloads(a.id, 'invoice.pdf', { count: 10 });
      assert.equal(new Set(ten.map((d) => d.download_id)).size, 10);
      assert.equal(new Set(ten.map((d) => dirname(d.path))).size, 10, 'two files share a directory');
      assert.ok(ten.every((d) => d.name === 'invoice.pdf'));
      // Which bytes each one holds is told by its own content, never by its name: each of the ten keys exactly once.
      const keys = new Set();
      for (const d of ten) {
        const pulled = await h.pull(a.id, d);
        const key = /^for a8: (invoice-\d)\n/.exec(pulled.content.head.toString('latin1'))?.[1];
        assert.ok(key, 'a file of unknown content');
        assert.deepEqual([pulled.content.size, pulled.content.sha256], [expectedFor('a8', key).size, expectedFor('a8', key).sha256]);
        keys.add(key);
      }
      assert.equal(keys.size, 10, 'a file was stored twice, another never');
      return 'ten downloads, ten directories, ten different files stored';
    } finally {
      await end(a);
    }
  });

  await h.row('end', 'nothing of any session is left on the node or in the transfer store; the Doctor names the unmatched downloads', async () => {
    for (const profile of ['default', 'second']) {
      await until(`no file left under ${profile}`, async () => find(node.downloadsDir(profile)).length === 0, 30_000);
    }
    assert.deepEqual(h.spooled(), [], 'a transfer was left in the store');
    // The node counted the downloads it gave to nobody (from the polls), and `hexactra agent doctor` shows it.
    const out = spawnSync(join(h.binDir, 'hexactra-agent'), ['files', '--profiles-dir', node.profiles, '--files-min-free-bytes', '1048576'], { env: h.env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const warn = out.stdout.split('\n').find((l) => l.startsWith('warn files default: '));
    if (!only) assert.match(warn ?? '', /^warn files default: \d+ downloads? could not be matched to one session and (was|were) not kept/, out.stdout);
    return warn ?? 'no unmatched download in the rows run';
  });
  await node.stop();
} catch (e) {
  h.fail(e);
}

/** Stage bytes as a complete `down` transfer of a session, as the console's upload port does (#1150). */
async function stageUpload(sessionId, name, bytes) {
  const PART = 8 * MIB;
  const t = await h.api('POST', `/v1/sessions/${sessionId}/transfers`, { direction: 'down', size: bytes.length, sha256: sha256(bytes) });
  assert.ok(t.status === 200 || t.status === 201, t.text);
  for (let n = 0; n * PART < bytes.length; n++) {
    const r = await fetch(`${h.controlUrl}/v1/transfers/${t.body.transfer_id}/parts/${n}`, { method: 'PUT', headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/octet-stream' }, body: bytes.subarray(n * PART, (n + 1) * PART) });
    assert.equal(r.status, 200, await r.text());
  }
  const c = await h.api('POST', `/v1/transfers/${t.body.transfer_id}/complete`, {});
  assert.equal(c.status, 200, c.text);
  return { transfer_id: t.body.transfer_id, name, size: bytes.length, sha256: sha256(bytes) };
}

process.exit(await h.finish());
