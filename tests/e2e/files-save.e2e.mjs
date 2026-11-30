#!/usr/bin/env node
// The two ways a file leaves Chrome that are not a download event (E57.14, #1148), on real, headful Chromium:
//
//   - the page as a PDF (`print_pdf`): `Page.printToPDF` in the extension, saved as a download of the session, moved
//     off the node with `download_pull`;
//   - the operating system's Save dialog (`save_dialog_accept`, `save_pull`): a page's `showSaveFilePicker`, answered
//     by the node agent with `xdotool` and a path it built, and a download's own dialog ("Ask where to save each
//     file"), accepted with Enter and nothing typed.
//
//   test -> hexactra-control (transfer store) <- hexactra-agent (xdotool, save_pull) <- the node's disk <- Chromium
//                                                 native host -> Hexactra extension (print_pdf, save_dialog_state)
//
// The dialogs are the real GTK dialogs of a real Chromium on the test's display; the keys are the node agent's own
// `xdotool` calls. Never headless. A row never passes by being skipped.
//
// Requirements beyond the harness's: `xdotool` (the node needs it too) and `pdftotext`/`pdfinfo` (poppler-utils), which
// this test reads the PDF's text with.
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-save.e2e.mjs
//   HEXACTRA_E2E_ROWS=1,5   only these rows (development; CI runs them all)

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHarness, until, sleep, find } from './lib/files-harness.mjs';
import { MIB, sha256 } from './remote-fixture/files/fixture.mjs';

const only = process.env.HEXACTRA_E2E_ROWS ? new Set(process.env.HEXACTRA_E2E_ROWS.split(',').map((s) => s.trim())) : null;
if (only && process.env.CI) throw new Error('HEXACTRA_E2E_ROWS is for development: CI runs every row');
for (const tool of ['xdotool', 'pdftotext', 'pdfinfo']) {
  if (spawnSync(tool, [tool === 'xdotool' ? 'version' : '-v']).error) throw new Error(`${tool} is not installed (xdotool; poppler-utils)`);
}

const h = await createHarness({ prefix: 'hexactra-save-e2e-' });
const row = (id, name, fn) => (only && !only.has(String(id)) ? undefined : h.row(id, name, fn));
const siteHost = new URL(h.site).hostname;
const scratch = mkdtempSync(join(tmpdir(), 'hexactra-save-e2e-pdf-'));
const x = (...args) => spawnSync('xdotool', args, { encoding: 'utf8' });
/** The titles of the windows on the display (the test's own look at the desktop; the agent never matches a title). */
const windows = () => (x('search', '--onlyvisible', '--name', '.').stdout ?? '').trim().split('\n').filter(Boolean).map((id) => x('getwindowname', id).stdout.trim());
const dialogs = () => windows().filter((t) => /^(Save|Warning|Open|Select)/.test(t));

/** The whole content of a complete transfer (these files are small), then the transfer is deleted as the console does. */
async function contentOf(transferId) {
  const r = await fetch(`${h.controlUrl}/v1/transfers/${transferId}/content`, { headers: { authorization: `Bearer ${h.token}` } });
  assert.equal(r.status, 200);
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.equal((await h.api('DELETE', `/v1/transfers/${transferId}`)).status, 204);
  return bytes;
}
/** What a PDF says: its text (`pdftotext`) and its first page's size (`pdfinfo`). */
function readPdf(bytes) {
  const file = join(scratch, `${sha256(bytes).slice(0, 12)}.pdf`);
  writeFileSync(file, bytes);
  const text = spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  const info = spawnSync('pdfinfo', [file], { encoding: 'utf8' });
  assert.equal(info.status, 0, info.stderr);
  const size = /Page size:\s+([\d.]+) x ([\d.]+) pts/.exec(info.stdout);
  return { text: text.stdout, pages: Number(/Pages:\s+(\d+)/.exec(info.stdout)?.[1]), width: Number(size?.[1]), height: Number(size?.[2]) };
}
/**
 * No answer the fabric gave holds a file's bytes, and none but a `downloads_poll` (whose `path` is the extension's
 * word to the node agent, confined before it is read) holds a path on the node.
 */
function assertAnswersHoldNoPathAndNoBytes() {
  for (const a of h.answers) {
    assert.ok(!a.includes('JVBERi0'), 'an answer holds the bytes of a PDF');
    if (a.includes('"downloads_poll"')) continue;
    for (const p of [h.work, 'hexactra-staging', 'native-']) assert.ok(!a.includes(p), `an answer holds a node path: ${a.slice(0, 400)}`);
  }
}

try {
  await h.startControl();

  // =====================================================================================================================
  // An unattended node: the agent launches Chromium, and the node's files are where a real node has them.
  const node = await h.startUnattendedNode({ name: 'save-e2e-node' });
  const dir = node.downloadsDir();
  const staging = join(node.profiles, '..', 'hexactra-staging', 'default');
  const s = await node.session();
  let tab;
  async function open(session, path, tabId) {
    const op = await h.act(session, { type: 'navigate', url: `${h.site}${path}`, ...(tabId === undefined ? {} : { tab_id: tabId }) });
    const id = tabId ?? op.tab_id ?? (await h.act(session, { type: 'tabs' })).tabs.find((t) => t.active)?.id;
    await until('the page', async () => (await h.evaluate(session, `document.readyState === 'complete'`, id)) === true);
    return id;
  }
  const pageState = (session, tabId) => h.evaluate(session, 'JSON.stringify(window.saved)', tabId).then(JSON.parse);
  const stray = (session, tabId) => h.evaluate(session, `document.getElementById('stray').value`, tabId);
  /** A person's click on the page's Save button: the picker needs a trusted gesture and its tab in front. */
  async function clickSave(session, tabId) {
    await h.act(session, { type: 'activate_tab', tab_id: tabId });
    await h.act(session, { type: 'click', selector: '#save', tab_id: tabId });
    await until('the Save dialog', async () => dialogs().length === 1, 15_000);
  }
  /** `save_pull` until the page has written the file. */
  async function savePull(session, saveId, timeoutMs = 30_000) {
    let waited = 0;
    const end = Date.now() + timeoutMs;
    for (;;) {
      const op = await h.run(session, { type: 'save_pull', save_id: saveId });
      if (op.state === 'succeeded') return { ...op.result, waited };
      assert.match(op.error, /^SAVE_NOT_WRITTEN: /, JSON.stringify(op));
      waited += 1;
      assert.ok(Date.now() < end, 'the page never finished writing the file');
      await sleep(300);
    }
  }
  const nativeDirs = (session) => (existsSync(join(staging, session)) ? readdirSync(join(staging, session)).filter((n) => n.startsWith('native-')) : []);

  await h.row('0', 'a session on an unattended node opens the fixture site in real, headful Chromium', async () => {
    tab = await open(s, '/files/print.html');
    assert.equal(await h.evaluate(s, 'navigator.webdriver', tab), false);
    assert.match(await h.evaluate(s, 'navigator.userAgent', tab), /Chrome\//);
    assert.doesNotMatch(await h.evaluate(s, 'navigator.userAgent', tab), /Headless/i);
  });

  // ---------------------------------------------------------------------------------------------------------------------
  // A. The page as a PDF.

  await row(1, 'print_pdf stores a PDF whose text is the page\'s text', async () => {
    await open(s, '/files/print.html', tab);
    await until('the page\'s pictures', async () => (await h.evaluate(s, 'window.picturesReady === true', tab)) === true);
    const before = h.answers.length;
    const started = await h.act(s, { type: 'print_pdf', tab_id: tab });
    assert.deepEqual(Object.keys(started), ['download_id']);
    // The action's answer holds an id and no byte of the PDF.
    assert.ok(!h.answers.slice(before).some((a) => a.includes('JVBERi0')));
    const d = await h.nextDownload(s, (v) => v.download_id === started.download_id);
    // The session is told a download began, on the answer of `print_pdf` itself or of its next action (Chromium 131 creates the
    // download a moment after the call returns; Chrome 158 before).
    assert.ok(h.announced.get(s)?.some((x) => x.download_id === started.download_id), 'the PDF\'s download was never announced to its session');
    // A file the agent made for this session: rule 1, named after the page's title, from the page's site.
    assert.equal(d.rule, 'agent_started');
    assert.equal(d.name, 'Invoice 4411_ November.pdf');
    assert.equal(d.origin_domain, siteHost);
    assert.equal(d.state, 'complete');
    assert.equal(d.path, join(dir, 'Hexactra', s, String(d.download_id), d.name));
    const pulled = await h.act(s, { type: 'download_pull', download_id: d.download_id });
    const bytes = await contentOf(pulled.transfer_id);
    assert.equal(bytes.length, pulled.size);
    assert.equal(sha256(bytes), pulled.sha256);
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
    const pdf = readPdf(bytes);
    for (const text of ['Invoice 4411', 'Ana Souza', 'Desk lamp', 'EUR 1,234.56', 'Shipping to Curitiba', 'HX-PRINT-7731']) assert.ok(pdf.text.includes(text), `the PDF's text lacks ${JSON.stringify(text)}:\n${pdf.text}`);
    assert.ok(pdf.height > pdf.width, `portrait by default: ${pdf.width} x ${pdf.height}`);
    // Nothing of it is left on the node, and the page was not changed by being printed.
    assert.ok(!existsSync(d.path));
    assert.equal(await stray(s, tab), '');
    return `${pulled.size} bytes, ${pdf.pages} page(s), ${pdf.width} x ${pdf.height} pt`;
  });

  await row(2, 'print_pdf takes landscape and background', async () => {
    await open(s, '/files/print.html', tab);
    const sizes = {};
    for (const [key, options] of [['landscape', { landscape: true }], ['plain', { background: false }], ['coloured', {}]]) {
      const started = await h.act(s, { type: 'print_pdf', tab_id: tab, ...options });
      const d = await h.nextDownload(s, (v) => v.download_id === started.download_id);
      const pulled = await h.act(s, { type: 'download_pull', download_id: d.download_id });
      const bytes = await contentOf(pulled.transfer_id);
      const pdf = readPdf(bytes);
      sizes[key] = { bytes: bytes.length, wide: pdf.width > pdf.height };
      assert.ok(pdf.text.includes('HX-PRINT-7731'));
    }
    assert.equal(sizes.landscape.wide, true);
    assert.equal(sizes.plain.wide, false);
    // The green band is drawn only with backgrounds on: the PDF without it differs.
    assert.notEqual(sizes.plain.bytes, sizes.coloured.bytes);
    return JSON.stringify(sizes);
  });

  await row(3, 'A PDF of several megabytes is stored whole', async () => {
    await open(s, '/files/print.html?big=4', tab);
    await until('the page\'s pictures', async () => (await h.evaluate(s, 'window.picturesReady === true', tab)) === true);
    const started = await h.act(s, { type: 'print_pdf', tab_id: tab }, 120_000);
    const d = await h.nextDownload(s, (v) => v.download_id === started.download_id, { timeoutMs: 60_000 });
    assert.equal(d.state, 'complete', JSON.stringify(d));
    const pulled = await h.act(s, { type: 'download_pull', download_id: d.download_id }, 120_000);
    const bytes = await contentOf(pulled.transfer_id);
    assert.equal(sha256(bytes), pulled.sha256);
    // Larger than the 2 MiB a navigation's address may be: the data: address of a download has no such limit.
    assert.ok(bytes.length > 4 * MIB, `only ${bytes.length} bytes`);
    assert.ok(readPdf(bytes).text.includes('HX-PRINT-7731'));
    return `${(bytes.length / MIB).toFixed(1)} MiB`;
  });

  await row(4, 'print_pdf is a session\'s own: another session is told nothing', async () => {
    const other = await node.session();
    const otherTab = (await h.act(other, { type: 'new_tab', url: `${h.site}/files/print.html` })).tab_id;
    await until('the other tab', async () => (await h.evaluate(other, `document.readyState === 'complete'`, otherTab)) === true);
    const started = await h.act(other, { type: 'print_pdf', tab_id: otherTab });
    const d = await h.nextDownload(other, (v) => v.download_id === started.download_id);
    assert.equal(d.path, join(dir, 'Hexactra', other, String(d.download_id), d.name));
    assert.ok(!(await h.poll(s)).downloads.some((v) => v.download_id === d.download_id));
    const refused = await h.run(s, { type: 'download_pull', download_id: d.download_id });
    assert.match(refused.error, /^DOWNLOAD_NOT_FOUND: /);
    await h.endSession(other);
    await until('the other session\'s PDF to be gone from the node', async () => !existsSync(join(dir, 'Hexactra', other)), 20_000);
    await h.act(s, { type: 'activate_tab', tab_id: tab });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  // B. The native Save dialog of a page (`showSaveFilePicker`).

  await row(5, 'With no Save dialog on screen: NO_SAVE_DIALOG, and nothing is typed', async () => {
    tab = await open(s, '/files/save.html', tab);
    await h.act(s, { type: 'activate_tab', tab_id: tab });
    // The page's field has the keyboard: a stray key would land in it.
    await h.evaluate(s, `document.getElementById('stray').focus(); 1`, tab);
    assert.deepEqual(dialogs(), []);
    const op = await h.run(s, { type: 'save_dialog_accept' });
    assert.equal(op.state, 'failed', JSON.stringify(op));
    assert.match(op.error, /^NO_SAVE_DIALOG: /);
    assert.equal(await stray(s, tab), '');
    assert.deepEqual(nativeDirs(s), []);
    assert.equal((await pageState(s, tab)).state, 'idle');
  });

  await row(6, 'save_dialog_accept answers a page\'s Save dialog, and the file is stored', async () => {
    tab = await open(s, '/files/save.html?n=' + encodeURIComponent('export 2026.csv'), tab);
    await clickSave(s, tab);
    assert.equal((await pageState(s, tab)).state, 'asking');
    const before = h.answers.length;
    const r = await h.act(s, { type: 'save_dialog_accept' });
    assert.equal(r.kind, 'file');
    assert.equal(r.name, 'export 2026.csv');
    assert.match(r.save_id, /^[0-9a-f-]{36}$/);
    // The answer names the file and an id: never where it is on the node.
    assert.ok(!h.answers.slice(before).some((a) => a.includes(h.work) || a.includes('native-')), h.answers.at(-1));
    await until('the dialog to close', async () => dialogs().length === 0, 10_000);
    await until('the page to write the file', async () => (await pageState(s, tab)).state === 'written');
    assert.equal((await pageState(s, tab)).name, 'export 2026.csv');
    // On the node: one file, in the session's own directory, outside the browser's profile.
    assert.deepEqual(find(join(staging, s)), [join(staging, s, `native-${r.save_id}`, 'export 2026.csv')]);
    const pulled = await savePull(s, r.save_id);
    const expected = 'saved by the page\nsuggested: export 2026.csv\n';
    assert.equal(pulled.name, 'export 2026.csv');
    assert.equal(pulled.size, Buffer.byteLength(expected));
    assert.equal(pulled.sha256, sha256(expected));
    assert.equal((await contentOf(pulled.transfer_id)).toString(), expected);
    // Pulled once, and gone from the node.
    assert.deepEqual(find(join(staging, s)), []);
    assert.match((await h.run(s, { type: 'save_pull', save_id: r.save_id })).error, /^SAVE_NOT_FOUND: /);
    assert.equal(await stray(s, tab), '');
  });

  await row(7, 'Whatever name the page suggests, the typed path is inside the session\'s directory', async () => {
    const got = {};
    for (const suggested of ['../../x', '/etc/hexactra-e2e-escape', '..\\..\\boot.ini', '.hidden rc', 'résumé 履歴書.txt']) {
      tab = await open(s, '/files/save.html?n=' + encodeURIComponent(suggested), tab);
      await clickSave(s, tab);
      const r = await h.act(s, { type: 'save_dialog_accept' });
      assert.equal(r.kind, 'file');
      assert.ok(!/[\\/]/.test(r.name) && r.name !== '..' && !r.name.startsWith('.') && r.name.length > 0, JSON.stringify(r.name));
      await until('the page to write the file', async () => (await pageState(s, tab)).state === 'written');
      // Exactly one file, one level below the directory the agent made. On the node's disk it has the name the agent typed: the
      // name itself when it is plain ASCII, else `file` with its extension (xdotool types only keys the keyboard has reliably).
      const onDisk = /^[\x20-\x7e]+$/.test(r.name) ? r.name : `file${/\.[A-Za-z0-9]{1,15}$/.exec(r.name)?.[0] ?? ''}`;
      assert.deepEqual(find(join(staging, s)), [join(staging, s, `native-${r.save_id}`, onDisk)], suggested);
      const pulled = await savePull(s, r.save_id);
      assert.equal(pulled.name, r.name);
      assert.equal((await contentOf(pulled.transfer_id)).toString(), `saved by the page\nsuggested: ${suggested}\n`);
      got[suggested] = pulled.name;
    }
    // Nothing was written anywhere else the names point at.
    for (const outside of [join(staging, 'x'), join(staging, '..', 'x'), join(node.profiles, 'x'), '/etc/hexactra-e2e-escape', join(h.work, 'boot.ini')]) assert.ok(!existsSync(outside), `${outside} exists`);
    assert.deepEqual(find(staging), []);
    // A name that is not ASCII is kept as the file's name, although it was not typed.
    assert.equal(got['résumé 履歴書.txt'], 'résumé 履歴書.txt');
    return `stored as ${JSON.stringify(got)}`;
  });

  await row(8, 'A page that is still writing: SAVE_NOT_WRITTEN, then the whole file', async () => {
    tab = await open(s, '/files/save.html?slow=4000&n=slow.txt', tab);
    await clickSave(s, tab);
    const r = await h.act(s, { type: 'save_dialog_accept' });
    const first = await h.run(s, { type: 'save_pull', save_id: r.save_id });
    assert.match(first.error, /^SAVE_NOT_WRITTEN: /, JSON.stringify(first));
    const pulled = await savePull(s, r.save_id);
    assert.ok(pulled.waited >= 1);
    // Never half a file: what was stored is what the page had written when it closed its writer.
    assert.equal((await contentOf(pulled.transfer_id)).toString(), 'saved by the page\nsuggested: slow.txt\n');
    assert.deepEqual(h.spooled(), []);
    return `answered SAVE_NOT_WRITTEN ${pulled.waited + 1} time(s) first`;
  });

  await row(9, 'In a session with allowed sites the Save dialog is still answered; the model\'s desktop keys are not', async () => {
    const confined = await node.session({ allowed_domains: [siteHost] });
    const ct = (await h.act(confined, { type: 'new_tab', url: `${h.site}/files/save.html?n=confined.txt` })).tab_id;
    await until('the confined tab', async () => (await h.evaluate(confined, `document.readyState === 'complete'`, ct)) === true);
    await clickSave(confined, ct);
    const refused = await h.run(confined, { type: 'desktop_key', key: 'Escape' });
    assert.equal(refused.state, 'failed');
    assert.match(refused.error, /confined to allowed sites/);
    assert.equal(dialogs().length, 1, 'the refused desktop key reached the dialog');
    const r = await h.act(confined, { type: 'save_dialog_accept' });
    assert.equal(r.kind, 'file');
    await until('the page to write the file', async () => (await pageState(confined, ct)).state === 'written');
    // Another session cannot pull it.
    assert.match((await h.run(s, { type: 'save_pull', save_id: r.save_id })).error, /^SAVE_NOT_FOUND: /);
    const pulled = await savePull(confined, r.save_id);
    assert.equal((await contentOf(pulled.transfer_id)).toString(), 'saved by the page\nsuggested: confined.txt\n');
    // A file saved and never pulled goes with its session.
    await h.act(confined, { type: 'navigate', url: `${h.site}/files/save.html?n=left-behind.txt`, tab_id: ct });
    await until('the confined tab again', async () => (await h.evaluate(confined, `document.readyState === 'complete' && !!window.saved`, ct)) === true);
    await clickSave(confined, ct);
    const left = await h.act(confined, { type: 'save_dialog_accept' });
    await until('the page to write the file', async () => (await pageState(confined, ct)).state === 'written');
    assert.equal(find(join(staging, confined)).length, 1);
    await h.endSession(confined);
    await until('the session\'s saved file to be gone from the node', async () => !existsSync(join(staging, confined)), 20_000);
    assert.equal(left.kind, 'file');
    await h.act(s, { type: 'activate_tab', tab_id: tab });
  });

  await row(10, 'No answer of the fabric holds a node path or a file\'s bytes', async () => {
    assertAnswersHoldNoPathAndNoBytes();
    assert.deepEqual(h.spooled(), [], 'a transfer was left in the store');
  });

  await h.endSession(s);
  await node.stop();

  // =====================================================================================================================
  // An attended node whose person switched on "Ask where to save each file": every download waits behind Chrome's
  // native Save dialog.
  const own = await h.startAttendedNode({ name: 'save-e2e-attended', askWhereToSave: true });
  const a = await own.session();
  const personDir = own.downloadsDir();
  let at;

  await row(11, 'A download behind "Ask where to save each file": awaiting_save_dialog, accepted with Enter, stored', async () => {
    at = (await h.act(a, { type: 'new_tab', url: `${h.site}/files/matrix.html` })).tab_id;
    await until('the page', async () => (await h.evaluate(a, `document.readyState === 'complete' && !!document.getElementById('frame')`, at)) === true);
    await h.act(a, { type: 'activate_tab', tab_id: at });
    await h.act(a, { type: 'click', selector: '#attachment', tab_id: at });
    const d = await h.nextDownload(a, 'statement.csv', { ended: false });
    let seen;
    await until('the download to wait behind the Save dialog', async () => (seen = (await h.poll(a)).downloads.find((v) => v.download_id === d.download_id))?.state === 'awaiting_save_dialog', 20_000);
    assert.equal(dialogs().length, 1, JSON.stringify(windows()));
    assert.equal(seen.path, undefined);
    assert.deepEqual(find(join(personDir, 'Hexactra')), []);
    const r = await h.act(a, { type: 'save_dialog_accept' });
    // The dialog pointed at the routed path already: nothing was typed, and no directory was made for a path.
    assert.deepEqual(r, { kind: 'download', download_ids: [d.download_id] });
    await until('the download to complete', async () => (seen = (await h.poll(a)).downloads.find((v) => v.download_id === d.download_id))?.state === 'complete', 20_000);
    assert.equal(seen.path, join(personDir, 'Hexactra', a, String(d.download_id), 'statement.csv'));
    assert.deepEqual(dialogs(), []);
    await h.assertStored(a, seen, h.fixture.expected('statement.csv'), { downloadsDir: personDir });
    assert.deepEqual(find(join(h.work, 'state')).filter((f) => f.includes('native-')), []);
  });

  await row(12, 'The person\'s own Save dialog is not the session\'s: NO_SAVE_DIALOG, and it is left open', async () => {
    const person = await own.personOpens(`${h.siteOther}/files/matrix.html`);
    await until('the person\'s page', async () => (await person.evaluate(`document.readyState === 'complete'`)) === true);
    // The person saves a file of their own: Chrome asks them where.
    await person.evaluate(`save('/dl/attachment?name=mine.csv', 'mine.csv'); 1`);
    await until('the person\'s Save dialog', async () => dialogs().length === 1, 20_000);
    const op = await h.run(a, { type: 'save_dialog_accept' });
    assert.equal(op.state, 'failed', JSON.stringify(op));
    assert.match(op.error, /^NO_SAVE_DIALOG: /);
    // Their dialog is still there, untouched, and nothing of theirs was saved for the session.
    assert.equal(dialogs().length, 1);
    assert.ok(!(await h.poll(a)).downloads.some((v) => v.name === 'mine.csv'));
    assert.deepEqual(find(personDir).filter((f) => f.includes('mine')), []);
    // The person cancels it themselves (the test, as the person).
    x('key', '--clearmodifiers', '--', 'Escape');
    await until('the person\'s dialog to close', async () => dialogs().length === 0, 10_000).catch(() => undefined);
  });

  await h.endSession(a);
  await own.stop();
} catch (e) {
  h.fail(e);
}
rmSync(scratch, { recursive: true, force: true });
process.exit(await h.finish());
