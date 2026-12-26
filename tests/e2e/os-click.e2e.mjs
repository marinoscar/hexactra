#!/usr/bin/env node
// The node's own mouse lands on what it aims at (E59.15, #1327), on real, headful Chromium with the node's X pointer.
//
// The owner's AT&T run `fb836c85`: after a text-message code was typed into `#codeValue` with the node's keyboard
// (E59.13, #1321), the OS-level click on `#enterCodeSendButton` reported `pointer_missed` and fell back to the browser's
// mouse. Each row types a six-digit code the same way (`type`, `sensitive: true`, `expect_origin`), then clicks the
// button in the same sign-in, and needs both done by the node's keyboard and mouse (`method: "os"`, no `os_fallback`),
// with exactly one trusted click on the button:
//
//   1  the window at 0,0
//   2  the window not at 0,0, then moved again between two clicks (the offset kept for the window is not reused)
//   3  page zoom 125% (devicePixelRatio 1.25)
//   4  a bar appears above the page between two clicks (the bookmarks bar: the page moves down on the screen as it
//      does under an infobar)
//   5  a notice pushes the button down while the pointer travels to it (a layout shift right after typing)
//   6  a busy page: every pointer move keeps it busy 120 ms (a bot sensor), so the page sees the last move late
//   7  the button drawn inside an open shadow root (a web component)
//   8  a screen scale of 1.5 (`--force-device-scale-factor=1.5`, devicePixelRatio 1.5)
//   9  the same with the layout shift of row 5
//
// And a code split into six one-digit boxes (E61.21, #1640; owner run `70ae9144`: only the first digit was typed), every digit by the
// node's keyboard:
//
//   10  the page moves the focus to the next box by itself, then the button is clicked
//   11  the page never moves the focus
//   12  the page submits by itself on the last digit and takes the boxes away
//   13  aimed at a middle box, with Enter
//
//   test -> hexactra-control -> hexactra-agent (xdotool) -> native host -> Hexactra extension -> fixture page
//
// Never headless: the Chromium here has a window on the display the test runs under (`xvfb-run -a` in CI).
//
// Usage: LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a -s '-screen 0 1920x1200x24' node tests/e2e/os-click.e2e.mjs
//   (a screen as big as a node's: the scaled window of row 8 needs it)
//   HEXACTRA_E2E_ROWS=1,5   only these rows (development; CI runs them all)

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHarness, until, sleep } from './lib/files-harness.mjs';

const only = process.env.HEXACTRA_E2E_ROWS ? new Set(process.env.HEXACTRA_E2E_ROWS.split(',').map((s) => s.trim())) : null;
if (only && process.env.CI) throw new Error('HEXACTRA_E2E_ROWS is for development: CI runs every row');
if (spawnSync('xdotool', ['version']).error) throw new Error('xdotool is not installed');

const page = readFileSync(join(import.meta.dirname, 'remote-fixture', 'os-click', 'code.html'));
const h = await createHarness({
  prefix: 'hexactra-os-click-e2e-',
  handlers: [
    (req, res) => {
      if (new URL(req.url, 'http://x').pathname !== '/os-click/code.html') return false;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
      return true;
    },
  ],
});
const row = (id, name, fn) => (only && !only.has(String(id)) ? undefined : h.row(id, name, fn));
const x = (...args) => {
  const r = spawnSync('xdotool', args.map(String), { encoding: 'utf8' });
  assert.equal(r.status, 0, `xdotool ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const CODE = '482913';

/** The test's own look at the node's browser window (the agent finds it by `_NET_WM_PID`, as here). */
function chromeWindow(profiles) {
  const pid = spawnSync('pgrep', ['-o', '-f', `user-data-dir=${join(profiles, 'default')}`], { encoding: 'utf8' }).stdout.trim();
  assert.ok(pid, 'the node runs no browser');
  const ids = x('search', '--onlyvisible', '--pid', pid).split('\n').filter(Boolean);
  // The biggest visible window of the browser process: the browser window itself.
  const size = (id) => {
    const g = /Geometry: (\d+)x(\d+)/.exec(x('getwindowgeometry', id));
    return g ? Number(g[1]) * Number(g[2]) : 0;
  };
  return ids.sort((a, b) => size(b) - size(a))[0];
}

/** A sign-in tab on the code page of a new session; the tab in front. */
async function codePage(node, query = '') {
  const s = await node.session();
  const tab = (await h.act(s, { type: 'new_tab', url: `${h.site}/os-click/code.html${query}` })).tab_id;
  await h.act(s, { type: 'activate_tab', tab_id: tab });
  await until('the code page', async () => (await h.evaluate(s, `document.readyState === 'complete'`, tab)) === true);
  return { s, tab };
}

/** Type the code with the node's keyboard, as a fabric-typed secret (the SMS code of the owner's run). */
async function typeCode({ s, tab }) {
  const typed = await h.act(s, { type: 'type', selector: '#codeValue', text: CODE, sensitive: true, expect_origin: h.site, tab_id: tab }, 90_000);
  assert.equal(typed.method, 'os', `the code: ${JSON.stringify(typed)}`);
  assert.equal(typed.os_fallback, undefined, `the code: ${JSON.stringify(typed)}`);
  return typed;
}

/** Click the code's submit button; it must be the node's mouse. */
async function clickSubmit({ s, tab }) {
  const clicked = await h.act(s, { type: 'click', selector: '#enterCodeSendButton', tab_id: tab }, 90_000);
  assert.equal(clicked.os_fallback, undefined, `the click fell back: ${JSON.stringify(clicked)}`);
  assert.equal(clicked.method, 'os', `the click: ${JSON.stringify(clicked)}`);
  return clicked;
}

/** What the page saw: its clicks and its state. */
async function seen({ s, tab }) {
  return JSON.parse(await h.evaluate(s, 'JSON.stringify({ clicks: __clicks, state: document.getElementById("state").textContent, moves: __moves, dpr: devicePixelRatio, screen: [screenX, screenY], inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight] })', tab));
}

function assertClicked(p, n = 1) {
  const onButton = p.clicks.filter((c) => c.on === 'enterCodeSendButton');
  assert.equal(onButton.length, n, `clicks: ${JSON.stringify(p.clicks)}`);
  assert.ok(onButton.every((c) => c.trusted), `clicks: ${JSON.stringify(p.clicks)}`);
  assert.equal(p.state, 'code sent: 6 digits');
}

/** One row: the code typed, the button clicked, both by the node; `between` runs before the click. */
async function signIn(node, query = '', { before, between } = {}) {
  const t = await codePage(node, query);
  if (before) await before(t);
  await typeCode(t);
  if (between) await between(t);
  const clicked = await clickSubmit(t);
  const p = await seen(t);
  assertClicked(p);
  await h.endSession(t.s);
  return { clicked, p, note: `${describe(p)}${clicked.os_aim ? `; aimed again (${clicked.os_aim})` : ''}` };
}
function describe(p) {
  return `dpr ${p.dpr}, window at ${p.screen.join(',')}, outer ${p.outer.join('x')}, inner ${p.inner.join('x')}`;
}

try {
  await h.startControl();
  const node = await h.startUnattendedNode({ name: 'os-click-node' });
  // The browser starts with the first session.
  await h.endSession((await codePage(node)).s);
  const win = () => chromeWindow(node.profiles);

  await row(1, 'the window at 0,0', async () => {
    x('windowmove', win(), 0, 0);
    await sleep(300);
    const { note } = await signIn(node);
    return note;
  });

  await row(2, 'the window not at 0,0, moved again between two clicks', async () => {
    x('windowmove', win(), 160, 110);
    await sleep(500);
    const t = await codePage(node);
    await typeCode(t);
    await clickSubmit(t);
    // The same sign-in, the window elsewhere: the offset the agent learned for it no longer holds.
    x('windowmove', win(), 37, 64);
    await sleep(500);
    await clickSubmit(t);
    const p = await seen(t);
    assertClicked(p, 2);
    await h.endSession(t.s);
    x('windowmove', win(), 0, 0);
    await sleep(300);
    return describe(p);
  });

  await row(3, 'page zoom 125% (devicePixelRatio 1.25)', async () => {
    const zoom = async (keys) => {
      x('windowfocus', '--sync', win());
      for (const k of keys) x('key', '--clearmodifiers', k);
      await sleep(600);
    };
    try {
      const { p } = await signIn(node, '', { before: () => zoom(['ctrl+plus', 'ctrl+plus']) });
      assert.ok(Math.abs(p.dpr - 1.25) < 0.01, `dpr ${p.dpr}`);
      return describe(p);
    } finally {
      // Chrome keeps a zoom per site: back to 100% for the next rows.
      const t = await codePage(node);
      await zoom(['ctrl+0']);
      await h.endSession(t.s);
    }
  });

  await row(4, 'a bar appears above the page between two clicks (as an infobar)', async () => {
    const t = await codePage(node);
    await typeCode(t);
    await clickSubmit(t);
    const before = await seen(t);
    // The bookmarks bar: the page's top moves down on the screen and the window stays where it is.
    x('windowfocus', '--sync', win());
    x('key', '--clearmodifiers', 'ctrl+shift+b');
    await until('the bar', async () => (await seen(t)).inner[1] < before.inner[1], 5000);
    try {
      await clickSubmit(t);
      const p = await seen(t);
      assertClicked(p, 2);
      return `page height ${before.inner[1]} -> ${p.inner[1]}; ${describe(p)}`;
    } finally {
      x('windowfocus', '--sync', win());
      x('key', '--clearmodifiers', 'ctrl+shift+b');
      await h.endSession(t.s);
    }
  });

  await row(5, 'a notice pushes the button down while the pointer travels to it (layout shift after typing)', async () => {
    const { note } = await signIn(node, '?shift=1');
    return note;
  });

  await row(6, 'a busy page: each pointer move keeps it busy 120 ms', async () => {
    const { note } = await signIn(node, '?busy=120');
    return note;
  });

  await row(7, 'the button inside an open shadow root', async () => {
    const { p } = await signIn(node, '?shadow=1');
    // The click reached the button inside the shadow root (the page sees it on its host).
    assert.ok(['SPAN', 'BUTTON'].includes(p.clicks.find((c) => c.on === 'enterCodeSendButton')?.inner), JSON.stringify(p.clicks));
    return describe(p);
  });

  const typeBoxes = async (t, extra = {}) => {
    const typed = await h.act(t.s, { type: 'type', selector: '#codeValue', text: CODE, sensitive: true, expect_origin: h.site, tab_id: t.tab, ...extra }, 90_000);
    assert.equal(typed.method, 'os', JSON.stringify(typed));
    assert.equal(typed.os_fallback, undefined, JSON.stringify(typed));
    assert.ok(!JSON.stringify(typed).includes(CODE));
    // What the page took, and that no box was filled by script.
    const p = JSON.parse(await h.evaluate(t.s, `JSON.stringify({ right: (window.__code ?? code()) === ${JSON.stringify(CODE)}, untrusted: window.__untrusted, state: document.getElementById('state').textContent })`, t.tab));
    assert.equal(p.right, true, 'the boxes do not hold the code');
    assert.equal(p.untrusted, 0);
    return { typed, state: p.state };
  };
  await row(10, 'a code split into boxes; the page moves the focus', async () => {
    const t = await codePage(node, '?boxes=auto');
    const { typed } = await typeBoxes(t);
    assert.deepEqual([typed.boxes, typed.filled], [6, 6]);
    await clickSubmit(t);
    assertClicked(await seen(t));
    await h.endSession(t.s);
    return `${typed.filled} of ${typed.boxes} boxes`;
  });
  await row(11, 'a code split into boxes; the page never moves the focus', async () => {
    const t = await codePage(node, '?boxes=still');
    const { typed } = await typeBoxes(t);
    assert.deepEqual([typed.boxes, typed.filled], [6, 6]);
    await h.endSession(t.s);
    return `${typed.filled} of ${typed.boxes} boxes`;
  });
  await row(12, 'a code split into boxes; the page submits by itself', async () => {
    const t = await codePage(node, '?boxes=submit');
    const { typed, state } = await typeBoxes(t, { submit: true });
    assert.equal(typed.gone, true);
    assert.equal(state, 'code sent: 6 digits');
    await h.endSession(t.s);
    return state;
  });
  await row(13, 'a code split into boxes; aimed at a middle box, with Enter', async () => {
    const t = await codePage(node, '?boxes=auto');
    const { typed, state } = await typeBoxes(t, { selector: '#codeValue3', submit: true });
    assert.equal(typed.submitted, 'os');
    assert.equal(state, 'code sent: 6 digits');
    await h.endSession(t.s);
    return state;
  });

  await node.stop();
  const scaled = only && !only.has('8') && !only.has('9') ? null : await h.startUnattendedNode({ name: 'os-click-scaled', browserArgs: ['--force-device-scale-factor=1.5'] });
  await row(8, 'a screen scale of 1.5', async () => {
    const { p } = await signIn(scaled);
    assert.equal(p.dpr, 1.5);
    return describe(p);
  });
  await row(9, 'a screen scale of 1.5 with a layout shift after typing', async () => {
    const { p, note } = await signIn(scaled, '?shift=1');
    assert.equal(p.dpr, 1.5);
    return note;
  });
  await scaled?.stop();
} catch (e) {
  h.fail(e);
}
process.exit(await h.finish());
