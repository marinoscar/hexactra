// E57.1 spike (#1134). The whole experiment runs inside this service worker, so Chrome is launched the way the
// product launches it: no remote debugging port, no automation flag. The harness (run.mjs) writes config.json
// next to this file and receives the results over HTTP on /ctl/*.
const t0 = Date.now();
const ev = [];
const clip = (s, n = 160) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…(${s.length})` : s);
const log = (kind, data = {}) => ev.push({ t: Date.now() - t0, kind, ...data });
let cfg = null;
let route = true; // onDeterminingFilename suggests Hexactra/<session>/<id>/<name>
const session = 'sessA';
const ctl = (u) => typeof u === 'string' && u.includes('/ctl/');
const item = (i) => ({ id: i.id, url: clip(i.url), finalUrl: clip(i.finalUrl), referrer: clip(i.referrer), mime: i.mime, filename: i.filename, state: i.state, danger: i.danger, paused: i.paused, error: i.error, byExtensionId: i.byExtensionId, bytesReceived: i.bytesReceived, totalBytes: i.totalBytes, exists: i.exists });

chrome.downloads.onCreated.addListener((i) => log('created', item(i)));
chrome.downloads.onChanged.addListener((d) => log('changed', { d: JSON.parse(clip(JSON.stringify(d), 600).replace(/…\(\d+\)$/, '') || '{}') }));
chrome.downloads.onErased.addListener((id) => log('erased', { id }));
chrome.downloads.onDeterminingFilename.addListener((i, suggest) => {
  log('determining', { ...item(i), routed: route });
  if (route) suggest({ filename: `Hexactra/${session}/${i.id}/${i.filename}`, conflictAction: 'uniquify' });
  else suggest();
});
const wr = (kind) => (d) => {
  if (ctl(d.url)) return;
  const cd = (d.responseHeaders ?? []).find((h) => h.name.toLowerCase() === 'content-disposition')?.value;
  log(kind, { url: clip(d.url), tabId: d.tabId, frameId: d.frameId, type: d.type, initiator: d.initiator, status: d.statusCode, cd, redirectUrl: clip(d.redirectUrl) });
};
chrome.webRequest.onBeforeRequest.addListener(wr('wr.before'), { urls: ['<all_urls>'] });
chrome.webRequest.onBeforeRedirect.addListener(wr('wr.redirect'), { urls: ['<all_urls>'] });
chrome.webRequest.onHeadersReceived.addListener(wr('wr.headers'), { urls: ['<all_urls>'] }, ['responseHeaders']);
chrome.debugger.onEvent.addListener((src, method, params) => log('cdp', { tabId: src.tabId, method, params: clip(JSON.stringify(params ?? {}), 300) }));
chrome.tabs.onCreated.addListener((t) => log('tab.created', { tabId: t.id, openerTabId: t.openerTabId }));
chrome.tabs.onRemoved.addListener((tabId) => log('tab.removed', { tabId }));
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => log('nav.target', { tabId: d.tabId, sourceTabId: d.sourceTabId, url: clip(d.url) }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (path, body) => fetch(`${cfg.server}/ctl/${path}`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
const attempt = async (fn) => {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
};

async function openTab(url) {
  const tab = await chrome.tabs.create({ url, active: true });
  for (let i = 0; i < 100; i++) {
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    if (t?.status === 'complete') break;
    await sleep(100);
  }
  await chrome.debugger.attach({ tabId: tab.id }, '1.3');
  return tab.id;
}
const cdp = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);
async function evalIn(tabId, expression) {
  const r = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`page script: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
/** A trusted click (Input.dispatchMouseEvent), the way the product clicks. No CDP domain is enabled. */
async function click(tabId, selector) {
  const p = await evalIn(tabId, `(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  return p;
}
const allIds = async () => new Set((await chrome.downloads.search({})).map((i) => i.id));
async function waitNew(before, expect, timeout) {
  const end = Date.now() + timeout;
  let fresh = [];
  while (Date.now() < end) {
    fresh = (await chrome.downloads.search({})).filter((i) => !before.has(i.id));
    const settled = fresh.filter((i) => i.state !== 'in_progress' || i.danger !== 'safe');
    if (fresh.length >= expect && settled.length === fresh.length) break;
    await sleep(200);
  }
  return fresh;
}
async function withStat(items) {
  const out = [];
  for (const i of items) out.push({ ...item(i), disk: i.filename ? await post('stat', { path: i.filename }) : null });
  return out;
}
/** What the events say about one case: which listeners fired and which tab the response was seen on. */
function summarise(tabId, mark, items) {
  const es = ev.slice(mark);
  const ids = new Set(items.map((i) => i.id));
  const urls = new Set(items.flatMap((i) => [i.url, i.finalUrl]).filter(Boolean));
  const headers = es.filter((e) => e.kind === 'wr.headers' && urls.has(e.url));
  return {
    testTab: tabId,
    onCreated: es.some((e) => e.kind === 'created' && ids.has(e.id)),
    onDeterminingFilename: es.some((e) => e.kind === 'determining' && ids.has(e.id)),
    onChanged: es.some((e) => e.kind === 'changed' && ids.has(e.d?.id)),
    webRequestHeaders: headers.map((h) => ({ tabId: h.tabId, frameId: h.frameId, type: h.type, initiator: h.initiator, cd: h.cd })),
    tabsOpened: es.filter((e) => e.kind === 'tab.created' || e.kind === 'nav.target').map((e) => ({ kind: e.kind, tabId: e.tabId, opener: e.openerTabId ?? e.sourceTabId })),
    tabsClosed: es.filter((e) => e.kind === 'tab.removed').map((e) => e.tabId),
    order: es.filter((e) => (e.kind === 'wr.headers' && urls.has(e.url)) || ((e.kind === 'created' || e.kind === 'determining') && ids.has(e.id))).map((e) => e.kind),
    cdpEvents: [...new Set(es.filter((e) => e.kind === 'cdp').map((e) => e.method))],
  };
}
async function dlCase(page, selector, { expect = 1, timeout = 10000, before: prep, base = cfg.a } = {}) {
  const mark = ev.length;
  const before = await allIds();
  const tabId = await openTab(base + page);
  if (prep) await prep(tabId);
  await click(tabId, selector);
  const items = await withStat(await waitNew(before, expect, timeout));
  await sleep(300);
  return { ...summarise(tabId, mark, items), items };
}

// ---------------------------------------------------------------------------------------------------------
const phases = {
  /** Q1, Q2, Q3, Q5, Q6, Q8 and the default half of Q4. Preferences: default_directory set, prompt off. */
  async downloads(out) {
    out.q8_ui = await attempt(() => chrome.downloads.setUiOptions({ enabled: false }));
    out.q1 = {};
    const cases = [
      ['attachment', '/dl.html', '#attachment'],
      ['attachment_unicode_name', '/dl.html', '#unicode'],
      ['a_download', '/dl.html', '#adownload'],
      ['blob', '/dl.html', '#blob'],
      ['data_url', '/dl.html', '#data'],
      ['form_post', '/dl.html', '#post'],
      ['redirect_chain', '/dl.html', '#redirect'],
      ['popup_blank_target', '/dl.html', '#blank'],
      ['popup_script_closes', '/dl.html', '#popup'],
      ['iframe_cross_origin', '/dl.html?frame=1', '#frame'],
      ['delayed_6s_blob', '/dl.html', '#delayed'],
      ['blob_page_sends_no_referrer', '/dl.html?noref=1', '#blob'],
      ['data_url_page_sends_no_referrer', '/dl.html?noref=1', '#data'],
      ['attachment_page_sends_no_referrer', '/dl.html?noref=1', '#attachment'],
    ];
    for (const [name, page, sel] of cases) out.q1[name] = await attempt(() => dlCase(page, sel));

    // Q3: is Page.downloadWillBegin reachable, and at what cost?
    out.q3 = {};
    out.q3.noDomainEnabled_cdpEventsSeenDuringAllCasesAbove = [...new Set(ev.filter((e) => e.kind === 'cdp').map((e) => e.method))];
    out.q3.withPageEnable = await attempt(() => dlCase('/dl.html', '#attachment', { before: (t) => cdp(t, 'Page.enable') }));
    const t3 = await openTab(`${cfg.a}/dl.html`);
    out.q3.browserSetDownloadBehavior = await attempt(() => cdp(t3, 'Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true }));
    out.q3.afterBrowserSetDownloadBehavior = await attempt(async () => {
      const mark = ev.length;
      const before = await allIds();
      await click(t3, '#attachment');
      const items = await waitNew(before, 1, 6000);
      return summarise(t3, mark, items);
    });

    // Q6: inline-viewable files saved with the profile's cookies by chrome.downloads.download.
    out.q6 = {};
    await openTab(`${cfg.a}/setcookie`);
    for (const kind of ['pdf', 'png', 'txt']) {
      out.q6[kind] = await attempt(async () => {
        const before = await allIds();
        const id = await chrome.downloads.download({ url: `${cfg.a}/inline/${kind}`, saveAs: false });
        const items = await withStat(await waitNew(before, 1, 6000));
        return { id, items, serverSawCookies: (await post('cookies', { kind })).cookies };
      });
    }

    // Q8: remove the file and the history entry.
    out.q8 = await attempt(async () => {
      const before = await allIds();
      const id = await chrome.downloads.download({ url: `${cfg.a}/file/attachment?q8`, saveAs: false });
      const [it] = await waitNew(before, 1, 6000);
      const onDiskBefore = await post('stat', { path: it.filename });
      const removeFile = await attempt(() => chrome.downloads.removeFile(id));
      const onDiskAfter = await post('stat', { path: it.filename });
      const [afterRemove] = await chrome.downloads.search({ id });
      const erase = await attempt(() => chrome.downloads.erase({ id }));
      const left = await chrome.downloads.search({ id });
      return { onDiskBefore, removeFile, onDiskAfter, existsFlagAfterRemove: afterRemove?.exists, erase, historyEntriesLeft: left.length };
    });

    // Q5: dangerous file types. Chrome for Testing has no Safe Browsing key, so only the built-in file-type policy acts.
    out.q5 = {};
    for (const ext of ['exe', 'sh', 'deb', 'desktop', 'jar', 'swf', 'crx', 'dll', 'apk', 'msi']) {
      out.q5[ext] = await attempt(async () => {
        const res = {};
        for (const how of ['click', 'api']) {
          const before = await allIds();
          if (how === 'click') {
            const t = await openTab(`${cfg.a}/dl.html?ext=${ext}`);
            await click(t, '#danger');
          } else await chrome.downloads.download({ url: `${cfg.a}/file/danger.${ext}?api`, saveAs: false });
          const [it] = await waitNew(before, 1, 4000);
          res[how] = it ? { state: it.state, danger: it.danger, filename: it.filename.split('/').slice(-1)[0] } : 'no download item';
          if (it && it.danger !== 'safe' && it.danger !== 'accepted' && !res.acceptDanger) {
            await sleep(2000);
            res.stillWaitingAfter2s = (await chrome.downloads.search({ id: it.id }))[0]?.state;
            const mark = ev.length;
            res.acceptDanger = await attempt(() => chrome.downloads.acceptDanger(it.id));
            await sleep(1500);
            const again = await chrome.downloads.search({ id: it.id });
            res.afterAcceptDanger = { found: again.length, state: again[0]?.state, danger: again[0]?.danger, events: ev.slice(mark).filter((e) => /changed|erased|created/.test(e.kind)), xWindows: (await post('xwindows', {})).windows };
            await post('xdismiss', {});
          }
          if (it?.state === 'in_progress') await chrome.downloads.cancel(it.id).catch(() => {});
        }
        return res;
      });
    }

    // Q4: one click, three files, with the profile's default setting; then with the extension's content setting.
    out.q4 = {};
    const multi = async () => {
      const r = await dlCase('/dl.html', '#multi', { expect: 3, timeout: 6000 });
      return { created: r.items.length, states: r.items.map((i) => `${i.state}/${i.filename.split('/').slice(-1)[0]}`), xWindows: (await post('xwindows', {})).windows.map((w) => w.name) };
    };
    out.q4.default = await attempt(multi);
    out.q4.contentSettingsSet = await attempt(() => chrome.contentSettings.automaticDownloads.set({ primaryPattern: 'http://127.0.0.1:*/*', setting: 'allow' }));
    out.q4.afterContentSettingAllow = await attempt(multi);
  },

  /** Q2 (second half): the person has "Ask where to save each file" on. */
  async noop() {},

  async prompt(out) {
    const watch = async (label, start) => {
      const before = await allIds();
      await start();
      await sleep(4000);
      const fresh = (await chrome.downloads.search({})).filter((i) => !before.has(i.id));
      out[label] = { items: await withStat(fresh), xWindows: (await post('xwindows', {})).windows };
      for (const i of fresh) if (i.state === 'in_progress') await chrome.downloads.cancel(i.id).catch(() => {});
      await post('xdismiss', {});
      await sleep(800);
    };
    out.baselineWindows = (await post('xwindows', {})).windows;
    await watch('api_saveAs_false_with_filename', () => chrome.downloads.download({ url: `${cfg.a}/file/attachment?p1`, saveAs: false, filename: 'Hexactra/sessA/api/report.csv' }));
    const t = await openTab(`${cfg.a}/dl.html`);
    await watch('click_with_routing_suggestion', () => click(t, '#attachment'));
    // Accept the dialog as it stands (Enter): where does it point when the extension suggested a path?
    out.click_with_suggestion_then_Enter = await attempt(async () => {
      const before = await allIds();
      const t3 = await openTab(`${cfg.a}/dl.html`);
      await click(t3, '#attachment');
      await sleep(3000);
      const pressed = await post('xenter', {});
      const items = await withStat(await waitNew(before, 1, 5000));
      return { pressed, items };
    });
    route = false;
    const t2 = await openTab(`${cfg.a}/dl.html`);
    await watch('click_without_suggestion', () => click(t2, '#attachment'));
  },

  /** Q4 (second half) and Q7: Preferences written before launch allow automatic downloads. */
  async prefs(out) {
    out.multiWithPreference = await attempt(async () => {
      const r = await dlCase('/dl.html', '#multi', { expect: 3, timeout: 6000, base: cfg.b });
      return { created: r.items.length, files: r.items.map((i) => `${i.state} ${i.filename}`) };
    });
    route = false;
    out.unroutedLandsInDefaultDirectory = await attempt(async () => (await dlCase('/dl.html', '#attachment')).items.map((i) => i.filename));
  },

  /** Asked by #1148: is Page.printToPDF a plain command, and can its result become a routed download? */
  async extras(out) {
    const t = await openTab(`${cfg.a}/dl.html`);
    out.printToPDF_without_Page_enable = await attempt(async () => {
      const r = await cdp(t, 'Page.printToPDF', { printBackground: true });
      const before = await allIds();
      await chrome.downloads.download({ url: `data:application/pdf;base64,${r.data}`, filename: 'page.pdf', saveAs: false });
      const items = await withStat(await waitNew(before, 1, 6000));
      return { base64Chars: r.data.length, startsWithPdfMagic: atob(r.data.slice(0, 8)).startsWith('%PDF'), savedAs: items.map((i) => ({ filename: i.filename, state: i.state, byExtensionId: i.byExtensionId === chrome.runtime.id, disk: i.disk })) };
    });
    out.cdpEventsSeen = [...new Set(ev.filter((e) => e.kind === 'cdp').map((e) => e.method))];
  },

  /** Q9, Q11, Q12 and the detection half of Q10. */
  async uploads(out) {
    out.fileSchemeAccess = await chrome.extension.isAllowedFileSchemeAccess();
    if (cfg.phase === 'uploads_force_installed') {
      // What a person sees on the extension's details page (is there an "Allow access to file URLs" switch?).
      await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}`, active: true });
      await sleep(2500);
      out.detailsPageScreenshot = await post('xshot', { name: `extension-details-${Date.now()}` });
    }
    const f = cfg.files;
    const received = async (c) => (await post('uploads', { case: c })).uploads;
    const fresh = async () => {
      await post('uploads_reset', {});
      return openTab(`${cfg.a}/up.html`);
    };
    const input = async (tabId, sel, files) => {
      const r = await cdp(tabId, 'Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(sel)})` });
      await cdp(tabId, 'DOM.setFileInputFiles', { objectId: r.result.objectId, files });
    };

    // Q9: DOM.setFileInputFiles on an object id from Runtime.evaluate. No domain enabled, no DOM.getDocument.
    out.q9_visible_input = await attempt(async () => {
      const t = await fresh();
      await input(t, '#f1', [f.small]);
      await sleep(800);
      return received('f1');
    });
    out.q9_hidden_input = await attempt(async () => {
      const t = await fresh();
      await input(t, '#hidden', [f.small]);
      await sleep(800);
      return received('hidden');
    });
    out.q9_multiple_three = await attempt(async () => {
      const t = await fresh();
      await input(t, '#fm', [f.small, f.second, f.accent]);
      await sleep(1200);
      return received('fm');
    });
    for (const k of ['accent', 'emoji', 'cjk']) {
      out[`q9_name_${k}`] = await attempt(async () => {
        const t = await fresh();
        await input(t, '#f1', [f[k]]);
        await sleep(800);
        return received('f1');
      });
    }
    out.q9_two_files_on_single_input = await attempt(async () => {
      const t = await fresh();
      await input(t, '#f1', [f.small, f.second]);
      await sleep(800);
      return received('f1');
    });
    out.q9_big_64mb = await attempt(async () => {
      const t = await fresh();
      const s = Date.now();
      await input(t, '#f1', [f.big]);
      for (let i = 0; i < 100 && !(await received('f1')).some((u) => u.size > 1e6); i++) await sleep(200);
      return { ms: Date.now() - s, uploads: await received('f1') };
    });

    // Can a page tell that a CDP domain is enabled? The known probe (a getter read when DevTools serialises a
    // console argument) answers for Runtime.enable; the same probe is run with only Page.enable.
    out.domain_probe = await attempt(async () => {
      const probe = `(()=>{let hit=false;const e=new Error('x');Object.defineProperty(e,'stack',{get(){hit=true;return ''}});console.debug(e);return hit})()`;
      const res = {};
      const t = await fresh();
      res.nothingEnabled = await evalIn(t, probe);
      await cdp(t, 'Page.enable');
      res.pageEnable = await evalIn(t, probe);
      await cdp(t, 'Page.disable');
      await cdp(t, 'Runtime.enable');
      res.runtimeEnable = await evalIn(t, probe);
      await cdp(t, 'Runtime.disable');
      res.afterDisable = await evalIn(t, probe);
      return res;
    });

    // The chooser a site opens from script (an input that is never in the document): intercept it, then set the files.
    for (const enable of [false, true]) {
      out[`chooser_intercept_${enable ? 'with' : 'without'}_Page_enable`] = await attempt(async () => {
        const t = await fresh();
        if (enable) await cdp(t, 'Page.enable');
        await cdp(t, 'Page.setInterceptFileChooserDialog', { enabled: true });
        const mark = ev.length;
        await click(t, '#scripted');
        let opened = null;
        for (let i = 0; i < 25 && !opened; i++) {
          opened = ev.slice(mark).find((e) => e.kind === 'cdp' && e.method === 'Page.fileChooserOpened');
          if (!opened) await sleep(200);
        }
        const res = { fileChooserOpened: opened?.params ?? null, nativeDialogOpened: (await post('xwindows', {})).windows.filter((w) => w.type.includes('_NET_WM_WINDOW_TYPE_DIALOG')).map((w) => w.name) };
        if (opened) {
          const p = JSON.parse(opened.params);
          res.set = await attempt(() => cdp(t, 'DOM.setFileInputFiles', { backendNodeId: p.backendNodeId, files: [f.small] }));
          await sleep(800);
          res.uploads = await received('scripted');
        }
        await cdp(t, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
        await post('xdismiss', {});
        return res;
      });
    }

    // A drop zone with no input: a trusted drag with real files (Input.dispatchDragEvent).
    out.drop_trusted_drag = await attempt(async () => {
      const t = await fresh();
      const p = await evalIn(t, `(()=>{const r=document.querySelector('#zone').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      const data = { items: [], files: [f.small, f.second], dragOperationsMask: 1 };
      const steps = {};
      for (const type of ['dragEnter', 'dragOver', 'drop']) steps[type] = await attempt(() => cdp(t, 'Input.dispatchDragEvent', { type, x: p.x, y: p.y, data }));
      await sleep(1000);
      return { steps, uploads: await received('zone') };
    });

    // Q11: an in-page DataTransfer. Bytes reach the page by a fetch made in the extension's isolated world.
    for (const [label, size] of [['1mb', 1 << 20], ['100mb', 100 << 20], ['500mb', 500 << 20]]) {
      out[`q11_datatransfer_${label}`] = await attempt(async () => {
        const t = await fresh();
        const s = Date.now();
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: t },
          args: [`${cfg.server}/ctl/bytes?size=${size}`],
          func: async (url) => {
            try {
              const blob = await (await fetch(url)).blob();
              const file = new File([blob], 'from-datatransfer.bin', { type: 'application/octet-stream' });
              const dt = new DataTransfer();
              dt.items.add(file);
              const el = document.querySelector('#f1');
              el.files = dt.files;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              const zone = document.querySelector('#zone');
              for (const type of ['dragenter', 'dragover', 'drop']) zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
              return { ok: true, size: file.size };
            } catch (e) {
              return { ok: false, error: String(e) };
            }
          },
        });
        const want = size;
        for (let i = 0; i < 600; i++) {
          const u = await received('f1');
          const z = await received('zone');
          if (u.some((x) => x.size === want) && z.some((x) => x.size === want)) break;
          if (r.result?.ok === false) break;
          await sleep(200);
        }
        return { page: r.result, ms: Date.now() - s, input: await received('f1'), zone: await received('zone') };
      });
    }

    // Q12 and Q10: the File System Access pickers. Only a native dialog can answer them.
    for (const intercept of [false, true]) {
      for (const which of ['open', 'save']) {
        out[`q12_${which}_picker_${intercept ? 'with' : 'without'}_interception`] = await attempt(async () => {
          const t = await fresh();
          if (intercept) {
            await cdp(t, 'Page.enable');
            await cdp(t, 'Page.setInterceptFileChooserDialog', { enabled: true });
          }
          const mark = ev.length;
          await click(t, `#${which}picker`);
          await sleep(2500);
          const res = {
            fileChooserOpened: ev.slice(mark).find((e) => e.kind === 'cdp' && e.method === 'Page.fileChooserOpened')?.params ?? null,
            nativeDialog: (await post('xwindows', {})).windows.filter((w) => w.type.includes('_NET_WM_WINDOW_TYPE_DIALOG')).map((w) => ({ name: w.name, class: w.class })),
          };
          // Q10: type the staged path into the native chooser with synthetic X input (XTEST), then Enter.
          res.typed = await post('xtype', which === 'open' ? { path: f.small } : { path: f.saveTarget, save: true });
          await sleep(2500);
          res.pageState = await evalIn(t, 'window.__picker ?? null').catch((e) => String(e));
          res.uploads = await received(`${which}picker`);
          res.savedOnDisk = which === 'save' ? await post('stat', { path: f.saveTarget }) : undefined;
          await post('xdismiss', {});
          return res;
        });
      }
    }

    // Q10: a plain <input type=file> opened by a trusted click, answered through the native chooser.
    out.q10_native_chooser_for_input = await attempt(async () => {
      const t = await fresh();
      await click(t, '#f1');
      await sleep(2500);
      const xw = await post('xwindows', {});
      const res = { chromePid: xw.chromePid, windowsWithDialog: xw.windows.map((w) => ({ id: w.id, name: w.name, class: w.class, type: w.type, pid: w.pid, transientFor: w.transientFor })) };
      res.typed = await post('xtype', { path: f.second });
      await sleep(2500);
      res.uploads = await received('f1');
      await post('xdismiss', {});
      return res;
    });
  },
};
phases.uploads_no_file_access = phases.uploads;
phases.uploads_force_installed = phases.uploads;

async function main() {
  cfg = await (await fetch(chrome.runtime.getURL('config.json'))).json();
  const over = await post('phase', {});
  if (over.phase) cfg.phase = over.phase;
  const out = { phase: cfg.phase, locale: cfg.locale, extensionId: chrome.runtime.id, userAgent: navigator.userAgent, installType: (await chrome.management?.getSelf?.().catch(() => null))?.installType };
  try {
    await phases[cfg.phase](out);
  } catch (e) {
    out.fatal = String(e?.stack ?? e);
  }
  await post('report', { out, events: cfg.keepEvents ? ev : undefined });
}
// A service worker restarts; the phase must run once per Chrome launch.
chrome.storage.session.get('ran').then(async ({ ran }) => {
  if (ran) return;
  await chrome.storage.session.set({ ran: true });
  await main();
});
