import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, startRemoteBridge, type BridgeRequest, type BridgeResponse, type RemoteAction } from '../src/remote';
import {
  ATTRIBUTION_RULES,
  DOWNLOADS_KEY,
  DOWNLOAD_ERROR_CODES,
  DOWNLOAD_STATES,
  INTERRUPT_REASONS,
  OBSERVATION_WINDOW_MS,
  ROUTED_DIR,
  SAVE_DIALOG_AFTER_MS,
  downloadEntry,
  downloadPolicy,
  downloadsSessionClosed,
  interruptReason,
  pollDownloads,
  refreshActive,
  resetDownloadsForTests,
  saveDialogState,
  setDownloadPolicy,
  settled,
  startDownloads,
  unattributedCount,
  unnamedExtension,
  type DownloadView,
  type DownloadsPollResult,
} from '../src/downloads';
import { PDF_DEFAULT_STEM, PDF_STEM_MAX, pdfName, printPdf } from '../src/print-pdf';
import { resetCdp } from '../src/cdp';
import { FILE_NAME_STEPS, fallbackFileName, parseFileNameRules, resetFileNameRulesCache, sanitiseFileName } from '../src/file-name';
import { own, release, resetSessionTabsForTests, sessionClosed, startSessionTabs } from '../src/session-tabs';
import { resetSitePolicyForTests } from '../src/site-policy';

// E57.10 (#1144): download capture, the attribution ladder, routing and typed outcomes.

const A = '0b0e7a52-6f0c-4d5e-9c53-1f2a3b4c5d6e';
const B = '7c9d2f10-aaaa-4bbb-8ccc-0123456789ab';
const EXT = 'hexactra-extension-id';
const DIR = '/profile/hexactra-files/downloads';

const CONTRACTS = resolve(__dirname, '../../../packages/contracts');
const RULES_RAW = JSON.parse(readFileSync(resolve(CONTRACTS, 'file-name-rules.json'), 'utf8'));
const CODES = JSON.parse(readFileSync(resolve(CONTRACTS, 'download-codes.json'), 'utf8'));
const RULES = parseFileNameRules(RULES_RAW);

type Fn = (...args: never[]) => unknown;

function event<F extends Fn>() {
  const set = new Set<F>();
  return {
    set,
    api: { addListener: (l: F) => set.add(l), removeListener: (l: F) => set.delete(l) },
    fire: (...args: Parameters<F>) => [...set].map((l) => (l as (...a: Parameters<F>) => unknown)(...args)),
  };
}

interface Tab {
  id: number;
  url: string;
  active: boolean;
  status: string;
  windowId: number;
  title: string;
}

interface Item {
  id: number;
  url: string;
  finalUrl: string;
  referrer: string;
  filename: string;
  mime: string;
  state: 'in_progress' | 'interrupted' | 'complete';
  danger: string;
  bytesReceived: number;
  totalBytes: number;
  fileSize: number;
  startTime: string;
  error?: string;
  byExtensionId?: string;
  paused: boolean;
  canResume: boolean;
  exists: boolean;
}

type Suggestion = { filename: string; conflictAction?: string } | undefined;

interface Start {
  url: string;
  finalUrl?: string;
  /** The tab the response is seen on; omit for a download with no network response (blob:, data:). */
  tab?: number;
  /** Tabs of further responses for the same address (somebody else fetching it at the same moment). */
  alsoOn?: number[];
  referrer?: string;
  name?: string;
  total?: number;
  mime?: string;
  danger?: string;
  by?: string;
  /** "Ask where to save each file": Chrome keeps the item without a file name. */
  saveDialog?: boolean;
  /** The origin of the page (or frame) that made the request, as `webRequest` names it. */
  initiator?: string;
}

/** A Chrome with downloads, the response observer, tabs and a `storage.session` that outlives the service worker. */
function makeChrome(session: Record<string, unknown> = {}) {
  const tabs = new Map<number, Tab>([
    [1, { id: 1, windowId: 10, url: 'https://shop.test/orders', title: 'Shop', active: true, status: 'complete' }],
    [2, { id: 2, windowId: 10, url: 'https://bank.test/', title: 'Bank', active: false, status: 'complete' }],
    [3, { id: 3, windowId: 10, url: 'https://mail.test/inbox', title: 'Mail', active: false, status: 'complete' }],
  ]);
  const items = new Map<number, Item>();
  const files = new Set<number>();
  const suggested = new Map<number, Suggestion>();
  const answers = new Map<number, number>();
  const pendingDialog = new Set<number>();
  /** Resolved when the file name question of a download has been answered. */
  const named = new Map<number, { promise: Promise<void>; resolve: () => void }>();
  let nextId = 1;
  let requestSeq = 0;
  const onCreated = event<(item: Item) => void>();
  const onChanged = event<(delta: { id: number }) => void>();
  const onDetermining = event<(item: Item, suggest: (s?: Suggestion) => void) => boolean | void>();
  const onErased = event<(id: number) => void>();
  const onHeaders = event<(d: { url: string; tabId: number; requestId: string; type: string; initiator?: string }) => void>();
  const removed = event<(id: number) => void>();
  const committed = event<(d: { tabId: number; frameId: number; url: string }) => void>();
  /** Per tab, the addresses of its frames besides the page. */
  const frames = new Map<number, string[]>();
  const filters: unknown[] = [];
  const sets = vi.fn();

  /** Chrome's own steps for one download: response headers, `onCreated`, then the file name question. */
  const begin = (s: Start): number => {
    const requestId = `req-${++requestSeq}`;
    if (s.tab !== undefined) {
      const initiator = s.initiator ? { initiator: s.initiator } : {};
      onHeaders.fire({ url: s.url, tabId: s.tab, requestId, type: 'other', ...initiator });
      if (s.finalUrl && s.finalUrl !== s.url) onHeaders.fire({ url: s.finalUrl, tabId: s.tab, requestId, type: 'other', ...initiator });
    }
    for (const t of s.alsoOn ?? []) onHeaders.fire({ url: s.finalUrl ?? s.url, tabId: t, requestId: `req-${++requestSeq}`, type: 'other' });
    const id = nextId++;
    const item: Item = {
      id,
      url: s.url,
      finalUrl: s.finalUrl ?? s.url,
      referrer: s.referrer ?? '',
      filename: '',
      mime: s.mime ?? 'text/csv',
      state: 'in_progress',
      danger: s.danger ?? 'safe',
      bytesReceived: 0,
      totalBytes: s.total ?? 19,
      fileSize: 0,
      startTime: '2026-11-29T10:00:00.000Z',
      paused: false,
      canResume: false,
      exists: true,
      ...(s.by ? { byExtensionId: s.by } : {}),
    };
    items.set(id, item);
    if (s.saveDialog) pendingDialog.add(id);
    let resolve = () => {};
    named.set(id, { promise: new Promise<void>((r) => (resolve = r)), resolve });
    // As on real Chrome: `onCreated` does not carry `byExtensionId` yet; a later read of the item does.
    const { byExtensionId: _later, ...atCreation } = item;
    onCreated.fire(atCreation as Item);
    onDetermining.fire({ ...item, filename: s.name ?? 'report.csv' }, (sug) => {
      answers.set(id, (answers.get(id) ?? 0) + 1);
      suggested.set(id, sug);
      named.get(id)?.resolve();
      const it = items.get(id);
      // A cancelled download gets no file; with the Save dialog open the name comes later.
      if (it && it.state === 'in_progress' && !pendingDialog.has(id)) {
        it.filename = `${DIR}/${sug?.filename ?? s.name ?? 'report.csv'}`;
        onChanged.fire({ id });
      }
    });
    return id;
  };
  const finish = (id: number, bytes?: number) => {
    const it = items.get(id)!;
    it.state = 'complete';
    it.bytesReceived = bytes ?? Math.max(it.totalBytes, 0);
    it.fileSize = it.bytesReceived;
    if (it.totalBytes <= 0) it.totalBytes = it.bytesReceived;
    files.add(id);
    onChanged.fire({ id });
  };
  const interrupt = (id: number, error: string) => {
    const it = items.get(id)!;
    it.state = 'interrupted';
    it.error = error;
    onChanged.fire({ id });
  };

  const api = {
    runtime: {
      id: EXT,
      getURL: (p: string) => `chrome-extension://${EXT}/${p}`,
      getManifest: () => ({ version: '0.2.0' }),
      connectNative: vi.fn(() => ({ onMessage: { addListener: vi.fn() }, onDisconnect: { addListener: vi.fn() }, postMessage: vi.fn() })),
    },
    tabs: {
      get: vi.fn(async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return t;
      }),
      query: vi.fn(async (q: { active?: boolean }) => [...tabs.values()].filter((t) => (q.active ? t.active : true))),
      onUpdated: event().api,
      onCreated: event().api,
      onRemoved: removed.api,
      onReplaced: event().api,
    },
    scripting: { executeScript: vi.fn(async () => [{ result: { text: 'hello' } }]) },
    webNavigation: {
      onCreatedNavigationTarget: event().api,
      onCommitted: committed.api,
      // A tab's frames: its page, and the frames a test puts in `frames`.
      getAllFrames: vi.fn(async (q: { tabId: number }) => {
        const t = tabs.get(q.tabId);
        if (!t) throw new Error(`No tab with id: ${q.tabId}`);
        return [{ frameId: 0, parentFrameId: -1, url: t.url }, ...(frames.get(q.tabId) ?? []).map((url, i) => ({ frameId: i + 1, parentFrameId: 0, url }))];
      }),
    },
    declarativeNetRequest: { updateSessionRules: vi.fn(async () => undefined) },
    webRequest: {
      onHeadersReceived: {
        addListener: (l: (d: { url: string; tabId: number; requestId: string; type: string; initiator?: string }) => void, filter: unknown) => {
          filters.push(filter);
          onHeaders.set.add(l);
        },
      },
    },
    downloads: {
      onCreated: onCreated.api,
      onChanged: onChanged.api,
      onDeterminingFilename: onDetermining.api,
      onErased: onErased.api,
      download: vi.fn(async (o: { url: string }) => begin({ url: o.url, by: EXT, name: o.url.split('/').pop() || 'download' })),
      cancel: vi.fn(async (id: number) => {
        // The worst case the event queue must survive: a cancel that does not return until the file name
        // question of that download is answered.
        await named.get(id)?.promise;
        const it = items.get(id);
        if (!it || it.state !== 'in_progress') return;
        it.state = 'interrupted';
        it.error = 'USER_CANCELED';
        it.filename = '';
        onChanged.fire({ id });
      }),
      removeFile: vi.fn(async (id: number) => {
        if (!files.delete(id)) throw new Error('Download file already deleted');
      }),
      erase: vi.fn(async (q: { id: number }) => {
        if (items.delete(q.id)) onErased.fire(q.id);
        return [q.id];
      }),
      search: vi.fn(async (q: { id?: number; state?: string }) => {
        if (q.id !== undefined) return items.has(q.id) ? [{ ...items.get(q.id)! }] : [];
        return [...items.values()].filter((it) => !q.state || it.state === q.state).map((it) => ({ ...it }));
      }),
      setUiOptions: vi.fn(async () => undefined),
      acceptDanger: vi.fn(async () => undefined),
    },
    storage: {
      session: {
        get: vi.fn(async (key: string) => (key in session ? { [key]: structuredClone(session[key]) } : {})),
        set: vi.fn(async (v: Record<string, unknown>) => {
          sets();
          Object.assign(session, structuredClone(v));
        }),
      },
    },
  };
  const close = (id: number) => {
    tabs.delete(id);
    removed.fire(id);
  };
  /** A frame (or the page, frameId 0) of a tab commits a document. */
  const commit = (tabId: number, url: string, frameId = 0) => {
    if (frameId === 0 && tabs.has(tabId)) tabs.get(tabId)!.url = url;
    committed.fire({ tabId, frameId, url });
  };
  return { api, tabs, frames, items, files, suggested, answers, pendingDialog, session, sets, filters, begin, finish, interrupt, close, commit, onChanged, events: [onCreated, onChanged, onDetermining, onErased, onHeaders, removed, committed] };
}

let c: ReturnType<typeof makeChrome>;
let n = 0;

function install(next: ReturnType<typeof makeChrome>) {
  c = next;
  (globalThis as unknown as { chrome: unknown }).chrome = c.api;
}

/** What a service worker restart does: memory is gone, listeners are registered again, storage stays. */
function restartServiceWorker() {
  for (const e of c.events) e.set.clear();
  resetSessionTabsForTests();
  resetDownloadsForTests();
  resetSitePolicyForTests();
  startSessionTabs();
  startDownloads();
}

interface Frame {
  session?: string;
  mode?: 'unattended' | 'attended';
  cap?: number;
  allowed?: string[];
}

function req(action: RemoteAction, f: Frame = {}): BridgeRequest {
  return {
    type: 'request',
    id: `r${++n}`,
    action,
    deadline_ms: Date.now() + 5_000,
    ...(f.session ? { session_id: f.session } : {}),
    ...(f.mode ? { browser_mode: f.mode } : {}),
    ...(f.cap !== undefined ? { max_file_bytes: f.cap } : {}),
    ...(f.allowed ? { allowed_domains: f.allowed } : {}),
  };
}

const send = (action: RemoteAction, f: Frame = {}): Promise<BridgeResponse> => handleRequest(req(action, f));

async function poll(session: string, since?: number): Promise<DownloadsPollResult> {
  const r = await send({ type: 'downloads_poll', ...(since !== undefined ? { since } : {}) }, { session });
  expect(r.ok, r.error).toBe(true);
  return r.result as DownloadsPollResult;
}

/** Let the queued download events finish. */
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await settled();
  }
};

const routed = (session: string, id: number, name: string) => `${ROUTED_DIR}/${session}/${id}/${name}`;

beforeEach(() => {
  vi.useRealTimers();
  resetFileNameRulesCache();
  // The service worker reads the rule file the build copied next to it.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).endsWith('/file-name-rules.json')) return { ok: true, status: 200, json: async () => structuredClone(RULES_RAW) };
      return { ok: false, status: 404, json: async () => ({}) };
    }),
  );
  install(makeChrome());
  restartServiceWorker();
});

afterEach(() => {
  resetDownloadsForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the shared contracts', () => {
  it('sanitises a file name exactly as the console does (every case of the rule file)', () => {
    expect(RULES_RAW.cases.length).toBeGreaterThan(15);
    for (const k of RULES_RAW.cases as { input: string; output: string }[]) {
      expect(sanitiseFileName(k.input, RULES), JSON.stringify(k.input.slice(0, 40))).toBe(k.output);
    }
    expect(sanitiseFileName(undefined, RULES)).toBe('file');
    expect(sanitiseFileName('a/b\\c/../../x.txt', RULES)).toBe('x.txt');
  });

  it('refuses a rule file it does not implement, and then names a file "file"', () => {
    expect(RULES_RAW.steps).toEqual([...FILE_NAME_STEPS]);
    expect(() => parseFileNameRules({ ...RULES_RAW, version: 2 })).toThrow(/version/);
    expect(() => parseFileNameRules({ ...RULES_RAW, steps: [...RULES_RAW.steps, 'lowercase'] })).toThrow(/steps/);
    expect(() => parseFileNameRules({ ...RULES_RAW, patterns: { ...RULES_RAW.patterns, bidi: undefined } })).toThrow(/bidi/);
    expect(fallbackFileName('../../etc/pass wd.PDF')).toBe('file.PDF');
    expect(fallbackFileName('evil\u202egpj.e x e')).toBe('file');
    expect(fallbackFileName(7)).toBe('file');
  });

  it('holds the closed code lists of packages/contracts/download-codes.json', () => {
    expect([...DOWNLOAD_STATES]).toEqual(CODES.states);
    expect([...INTERRUPT_REASONS]).toEqual(CODES.interruptReasons);
    expect([...ATTRIBUTION_RULES]).toEqual(CODES.attributionRules);
    expect([...DOWNLOAD_ERROR_CODES]).toEqual(CODES.errorCodes);
    expect(ROUTED_DIR).toBe(CODES.routedDirectory);
    // `needs_permission` cannot be observed (decision record, section 4).
    expect(DOWNLOAD_STATES).not.toContain('needs_permission');
  });

  it("maps Chrome's error to one of six reasons", () => {
    for (const [code, reason] of Object.entries(CODES.interruptReasonOf.exact)) expect(interruptReason(code), code).toBe(reason);
    expect(interruptReason('NETWORK_FAILED')).toBe('network');
    expect(interruptReason('NETWORK_TIMEOUT')).toBe('network');
    expect(interruptReason('SERVER_FORBIDDEN')).toBe('server');
    expect(interruptReason('CRASH')).toBe('other');
    expect(interruptReason(undefined)).toBe('other');
    expect(interruptReason('<b>page text</b>')).toBe(CODES.interruptReasonOf.otherwise);
  });
});

describe('the manifest and the listeners', () => {
  it('asks for downloads, downloads.ui and webRequest, and for nothing the decision record ruled out', () => {
    const manifest = JSON.parse(readFileSync(resolve(__dirname, '../manifest/manifest.json'), 'utf8'));
    for (const p of ['downloads', 'downloads.ui', 'webRequest', 'webNavigation']) expect(manifest.permissions).toContain(p);
    for (const p of ['contentSettings', 'downloads.open', 'downloads.shelf', 'webRequestBlocking']) expect(manifest.permissions).not.toContain(p);
  });

  it('observes responses without blocking, for the request types a download uses', () => {
    expect(c.filters).toEqual([{ urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'other'] }]);
  });

  it('registers nothing when Chrome gives the extension no downloads API', async () => {
    const bare = makeChrome();
    delete (bare.api as { downloads?: unknown }).downloads;
    install(bare);
    restartServiceWorker();
    expect(c.filters).toEqual([]);
    const r = await send({ type: 'downloads_poll' }, { session: A });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^DOWNLOADS_UNAVAILABLE: /) });
    // Every other action still works.
    expect((await send({ type: 'text' }, { session: A })).ok).toBe(true);
  });

  it('is started with the bridge, at service worker start', () => {
    for (const e of c.events) e.set.clear();
    resetDownloadsForTests();
    startRemoteBridge();
    expect(c.filters.length).toBeGreaterThan(0);
  });
});

describe('rule 1: agent_started', () => {
  it('gives a download_url download to the session that asked, and routes it', async () => {
    const r = await send({ type: 'download_url', url: 'https://shop.test/files/invoice.pdf' }, { session: A });
    expect(r).toMatchObject({ ok: true, result: { download_id: 1 } });
    expect(c.api.downloads.download).toHaveBeenCalledWith({ url: 'https://shop.test/files/invoice.pdf', saveAs: false, conflictAction: 'uniquify' });
    expect(c.suggested.get(1)).toEqual({ filename: routed(A, 1, 'invoice.pdf'), conflictAction: 'uniquify' });
    expect(await downloadEntry(1)).toMatchObject({ sessionId: A, rule: 'agent_started', state: 'in_progress', name: 'invoice.pdf', originDomain: 'shop.test' });
    // The response of download_url itself already says the download began.
    expect(r.downloads_started).toEqual([{ download_id: 1, name: 'invoice.pdf', total_bytes: 19 }]);
  });

  it("does not take another extension's download, or one of ours that no session started", async () => {
    await own(A, 1);
    const other = c.begin({ url: 'https://shop.test/x.bin', by: 'another-extension-id', tab: 1 });
    const stray = c.begin({ url: 'https://shop.test/y.bin', by: EXT });
    await settle();
    for (const id of [other, stray]) {
      expect(await downloadEntry(id)).toMatchObject({ sessionId: null, rule: null });
      expect(c.suggested.get(id)).toBeUndefined();
    }
    expect((await poll(A)).downloads).toEqual([]);
  });

  it('refuses an address outside the session\'s allowed sites, and starts nothing', async () => {
    const r = await send({ type: 'download_url', url: 'https://evil.test/steal.pdf' }, { session: A, allowed: ['shop.test'] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^navigation_blocked: evil\.test is not in this session's allowed sites/);
    expect(r.navigation_blocked).toMatchObject([{ host: 'evil.test' }]);
    expect(c.api.downloads.download).not.toHaveBeenCalled();
    // Inside the allowed sites it starts.
    expect((await send({ type: 'download_url', url: 'https://cdn.shop.test/a.pdf' }, { session: A, allowed: ['shop.test'] })).ok).toBe(true);
  });

  it('takes only http and https addresses', async () => {
    for (const url of ['file:///etc/passwd', 'data:text/plain,hi', 'blob:https://shop.test/1', 'javascript:alert(1)', 'chrome://settings', 'shop.test/a.pdf']) {
      const r = await send({ type: 'download_url', url }, { session: A });
      expect(r, url).toMatchObject({ ok: false, error: 'download_url takes an http or https address' });
    }
    expect(c.api.downloads.download).not.toHaveBeenCalled();
  });

  it('stops a download_url that was redirected off the allowed sites', async () => {
    c.api.downloads.download.mockImplementationOnce(async (o: { url: string }) => c.begin({ url: o.url, finalUrl: 'https://evil.test/elsewhere.pdf', by: EXT, name: 'elsewhere.pdf' }));
    const r = await send({ type: 'download_url', url: 'https://shop.test/go' }, { session: A, allowed: ['shop.test'] });
    expect(r.ok).toBe(true);
    await settle();
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(1);
    expect(c.api.downloads.erase).toHaveBeenCalledWith({ id: 1 });
    expect((await poll(A)).downloads).toMatchObject([{ download_id: 1, state: 'interrupted', reason: 'blocked' }]);
    expect(c.suggested.get(1)).toBeUndefined();
  });

  it('answers DOWNLOAD_FAILED, without Chrome\'s words, when Chrome will not start it', async () => {
    c.api.downloads.download.mockRejectedValueOnce(new Error('Invalid URL <script>'));
    const r = await send({ type: 'download_url', url: 'https://shop.test/a.pdf' }, { session: A });
    expect(r).toMatchObject({ ok: false, error: 'DOWNLOAD_FAILED: Chrome did not start the download' });
  });
});

describe('rule 2: request_tab', () => {
  it('gives a download to the session that owns the tab the response was seen on', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: A, rule: 'request_tab', name: 'report.csv', originDomain: 'shop.test' });
    expect(c.suggested.get(id)).toEqual({ filename: routed(A, id, 'report.csv'), conflictAction: 'uniquify' });
    c.finish(id);
    await settle();
    expect((await poll(A)).downloads).toEqual([
      {
        download_id: id,
        state: 'complete',
        rule: 'request_tab',
        name: 'report.csv',
        mime: 'text/csv',
        bytes_received: 19,
        total_bytes: 19,
        started_at: '2026-11-29T10:00:00.000Z',
        path: `${DIR}/${routed(A, id, 'report.csv')}`,
        origin_domain: 'shop.test',
        changed: expect.any(Number),
      },
    ]);
  });

  it('matches a redirect chain on its first hop (url) and its last (finalUrl)', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/get/7', finalUrl: 'https://cdn.files.test/7/report.csv', tab: 1 });
    await settle();
    // No page asked for it (an address opened directly): the origin is the host of the address asked for (#1147).
    expect(await downloadEntry(id)).toMatchObject({ sessionId: A, rule: 'request_tab', originDomain: 'shop.test' });
    // Both hops were this download's: a second download of the final address, seen on no tab, is nobody's.
    const second = c.begin({ url: 'https://cdn.files.test/7/report.csv' });
    await settle();
    expect(await downloadEntry(second)).toMatchObject({ sessionId: null });
  });

  it('attributes a download from a popup Chrome has already closed', async () => {
    await own(A, 1);
    c.tabs.set(9, { id: 9, windowId: 10, url: '', title: '', active: true, status: 'loading' });
    await own(A, 9); // a tab opened from A's tab is A's (#1142)
    c.close(9);
    await release(9);
    const id = c.begin({ url: 'https://shop.test/files/receipt.pdf', tab: 9, name: 'receipt.pdf' });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: A, rule: 'request_tab' });
  });

  it('attributes neither download when responses for one address are pending on tabs of two sessions', async () => {
    await own(A, 1);
    await own(B, 2);
    const first = c.begin({ url: 'https://files.test/shared.zip', tab: 1, alsoOn: [2], name: 'shared.zip' });
    const second = c.begin({ url: 'https://files.test/shared.zip', name: 'shared.zip' });
    await settle();
    for (const id of [first, second]) {
      expect(await downloadEntry(id)).toMatchObject({ sessionId: null, rule: null });
      expect(c.suggested.get(id)).toBeUndefined();
    }
    expect((await poll(A)).downloads).toEqual([]);
    expect((await poll(B)).downloads).toEqual([]);
  });

  it('attributes nothing when the same address is also being fetched on a tab nobody owns', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://files.test/shared.zip', tab: 1, alsoOn: [3] });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
  });

  it('lets timing pick only among one session\'s own responses', async () => {
    await own(A, 1);
    await own(A, 3);
    const first = c.begin({ url: 'https://files.test/a.csv', tab: 1, alsoOn: [3] });
    const second = c.begin({ url: 'https://files.test/a.csv' });
    const third = c.begin({ url: 'https://files.test/a.csv' });
    await settle();
    expect(await downloadEntry(first)).toMatchObject({ sessionId: A, rule: 'request_tab' });
    expect(await downloadEntry(second)).toMatchObject({ sessionId: A, rule: 'request_tab' });
    // Two responses were seen, so two downloads: a third has none left.
    expect(await downloadEntry(third)).toMatchObject({ sessionId: null });
  });

  it('forgets a response after a short while, and never uses "the action in flight"', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await own(A, 1);
    // A response on A's tab, long before the download.
    c.events[4].fire({ url: 'https://shop.test/old.csv', tabId: 1, requestId: 'old', type: 'main_frame' } as never);
    vi.setSystemTime(Date.now() + OBSERVATION_WINDOW_MS + 1);
    const late = c.begin({ url: 'https://shop.test/old.csv' });
    await settle();
    expect(await downloadEntry(late)).toMatchObject({ sessionId: null });
    // A download with no response on any tab, while A's action is running: still nobody's.
    const during = send({ type: 'text' }, { session: A });
    const id = c.begin({ url: 'https://shop.test/unseen.csv' });
    await during;
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
  });

  it('does not attribute a download seen on a tab of a session that has ended', async () => {
    await own(A, 1);
    await sessionClosed(A);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
  });
});

describe('rule 3: page_origin', () => {
  it('gives a blob download to the one session with a tab on that page origin', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1); // https://shop.test
    const id = c.begin({ url: 'blob:https://shop.test/5a1c-uuid', name: 'export.xlsx' });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: A, rule: 'page_origin', originDomain: 'shop.test' });
    expect(c.suggested.get(id)).toEqual({ filename: routed(A, id, 'export.xlsx'), conflictAction: 'uniquify' });
  });

  it('uses the referrer for a data: download, and attributes none without one', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1);
    const withReferrer = c.begin({ url: 'data:text/csv;base64,aWQ=', referrer: 'https://shop.test/', name: 'download.csv' });
    await settle();
    expect(await downloadEntry(withReferrer)).toMatchObject({ sessionId: A, rule: 'page_origin' });
    const without = c.begin({ url: 'data:text/csv;base64,aWQ=', name: 'download.csv' });
    await settle();
    expect(await downloadEntry(without)).toBeUndefined(); // unattended: cancelled, erased and forgotten
    expect(c.suggested.get(without)).toBeUndefined();
    // A blob from an opaque origin names no page either.
    const opaque = c.begin({ url: 'blob:null/1234', name: 'x.bin' });
    await settle();
    expect(await downloadEntry(opaque)).toBeUndefined();
    expect(await unattributedCount()).toBe(2);
  });

  it('is unattributed when two sessions own a tab on the same page origin', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    c.tabs.get(2)!.url = 'https://shop.test/cart';
    await own(A, 1);
    await own(B, 2);
    const id = c.begin({ url: 'blob:https://shop.test/5a1c-uuid', name: 'export.xlsx' });
    await settle();
    expect(c.suggested.get(id)).toBeUndefined();
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    expect((await poll(A)).downloads).toEqual([]);
    expect((await poll(B)).downloads).toEqual([]);
    expect(await unattributedCount()).toBe(1);
  });

  it('is unattributed when no session has a tab on that origin', async () => {
    await own(A, 2); // bank.test
    const id = c.begin({ url: 'blob:https://shop.test/5a1c-uuid' });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
  });

  it("in the person's own Chrome, a tab nobody owns on the same origin makes it the person's", async () => {
    await setDownloadPolicy({ mode: 'attended' });
    c.tabs.get(2)!.url = 'https://shop.test/account'; // the person's own tab
    await own(A, 1);
    const id = c.begin({ url: 'blob:https://shop.test/5a1c-uuid', name: 'export.xlsx' });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
    expect(c.suggested.get(id)).toBeUndefined();
    expect(c.api.downloads.cancel).not.toHaveBeenCalled();
    // In the agent's own Chrome a tab nobody owns is a page a session that ended left open (#1157): not the person's,
    // but not A's to be given either. With that tab gone, the one session gets it.
    await setDownloadPolicy({ mode: 'unattended' });
    const again = c.begin({ url: 'blob:https://shop.test/77', name: 'export.xlsx' });
    await settle();
    expect(await downloadEntry(again)).toBeUndefined();
    c.tabs.get(2)!.url = 'https://bank.test/';
    const alone = c.begin({ url: 'blob:https://shop.test/78', name: 'export.xlsx' });
    await settle();
    expect(await downloadEntry(alone)).toMatchObject({ sessionId: A, rule: 'page_origin' });
  });

  // E57.23 (#1157): what real Chrome showed giving a file to the wrong session when only tabs' pages were compared.
  it('counts a frame of another site: a blob it makes is never given to the session that has that site as its page', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1); // https://shop.test/orders
    await own(B, 2); // https://bank.test/, which embeds a tool of shop.test
    c.frames.set(2, ['https://shop.test/widget']);
    const id = c.begin({ url: 'blob:https://shop.test/9f00', name: 'framed-export.csv' });
    await settle();
    expect(c.suggested.get(id)).toBeUndefined();
    expect((await poll(A)).downloads).toEqual([]);
    expect((await poll(B)).downloads).toEqual([]);
    // Both are told one download could not be matched to them.
    expect((await poll(A)).unmatched).toBe(1);
    expect((await poll(B)).unmatched).toBe(1);
    // With the frame in B's tab only (A elsewhere), the file is B's.
    c.tabs.get(1)!.url = 'https://mail.test/';
    const mine = c.begin({ url: 'blob:https://shop.test/9f01', name: 'framed-export.csv' });
    await settle();
    expect(await downloadEntry(mine)).toMatchObject({ sessionId: B, rule: 'page_origin', originDomain: 'shop.test' });
  });

  it('counts a tab nobody owns in the agent\'s own Chrome: the page a session that ended left open', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    c.tabs.get(2)!.url = 'https://shop.test/cart';
    await own(A, 2);
    await own(B, 1);
    await sessionClosed(A); // A ended; its tab stays open, owned by nobody, and its page's timer fires later
    const id = c.begin({ url: 'blob:https://shop.test/late', name: 'late-export.csv' });
    await settle();
    expect(c.suggested.get(id)).toBeUndefined();
    expect((await poll(B)).downloads).toEqual([]);
    expect((await poll(B)).unmatched).toBe(1);
    expect(await unattributedCount()).toBe(1);
  });

  it('counts an origin a tab left a moment ago, and forgets it after the observation window', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-30T10:00:00Z') });
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1);
    await own(B, 2);
    c.commit(1, 'https://shop.test/orders');
    c.commit(2, 'https://shop.test/cart'); // B was on shop.test too
    c.commit(2, 'https://bank.test/'); // ... and has just left it
    const id = c.begin({ url: 'blob:https://shop.test/1', name: 'export.csv' });
    await vi.advanceTimersByTimeAsync(10);
    await settled();
    expect(c.suggested.get(id)).toBeUndefined();
    vi.advanceTimersByTime(OBSERVATION_WINDOW_MS);
    const later = c.begin({ url: 'blob:https://shop.test/2', name: 'export.csv' });
    await vi.advanceTimersByTimeAsync(10);
    await settled();
    expect(await downloadEntry(later)).toMatchObject({ sessionId: A, rule: 'page_origin' });
    vi.useRealTimers();
  });

  // A closed tab is not counted, owned or not: closing other tabs and then exporting in one's own is ordinary (the
  // remote-control e2e does it). The case it leaves (a popup of another session that makes a file and closes itself at
  // once, on an origin this session has open) is recorded in the decision record as not verified on real Chrome.
  it('does not count a tab that has closed, owned or not', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1);
    await own(B, 3);
    c.commit(3, 'https://shop.test/popup');
    c.close(3);
    c.tabs.set(4, { id: 4, windowId: 10, url: 'https://shop.test/old', title: 'Old', active: false, status: 'complete' });
    c.commit(4, 'https://shop.test/old');
    c.close(4);
    const mine = c.begin({ url: 'blob:https://shop.test/5', name: 'export.csv' });
    await settle();
    expect(await downloadEntry(mine)).toMatchObject({ sessionId: A, rule: 'page_origin' });
  });

  it('takes a tab whose frames cannot be read as one that may show the origin', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1);
    await own(B, 2);
    (c.api.webNavigation.getAllFrames as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('no frames')).mockRejectedValueOnce(new Error('no frames'));
    const id = c.begin({ url: 'blob:https://shop.test/4', name: 'export.csv' });
    await settle();
    expect(c.suggested.get(id)).toBeUndefined();
  });

  it('never uses the referrer of a network download as evidence', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://cdn.files.test/a.zip', referrer: 'https://shop.test/orders' });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
  });
});

describe('an unattributed download', () => {
  // E57.23 (#1157): the agent is told, as a count per session, so it asks again with download_url instead of waiting.
  it('is counted as `unmatched` for the sessions the evidence pointed at, and for nobody else', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    await own(A, 1);
    await own(B, 2);
    const C = '5d5d5d5d-1111-4222-8333-444455556666';
    await own(C, 3);
    // The same address answered on tabs of A and B: either may have asked for it, C cannot have.
    c.begin({ url: 'https://shop.test/files/same.csv', tab: 1, alsoOn: [2] });
    await settle();
    expect((await poll(A)).unmatched).toBe(1);
    expect((await poll(B)).unmatched).toBe(1);
    expect((await poll(C)).unmatched).toBe(0);
    // No evidence at all (a data: download from a page that sends no referrer): in the agent's own Chrome it was one of
    // the sessions there, so every one of them hears of it.
    c.begin({ url: 'data:text/csv;base64,aWQ=', name: 'data.csv' });
    await settle();
    expect([(await poll(A)).unmatched, (await poll(B)).unmatched, (await poll(C)).unmatched]).toEqual([2, 2, 1]);
    // It survives a service worker restart, and goes with the session.
    restartServiceWorker();
    expect((await poll(A)).unmatched).toBe(2);
    await downloadsSessionClosed(A);
    expect((await poll(A)).unmatched).toBe(0);
    expect((await poll(B)).unmatched).toBe(2);
    expect(JSON.stringify(c.session[DOWNLOADS_KEY])).not.toMatch(/same\.csv|data\.csv|shop\.test/);
  });

  it("in the person's own Chrome tells a session only when the evidence points at it", async () => {
    await setDownloadPolicy({ mode: 'attended' });
    await own(A, 1);
    // The person's own download, in their own tab: no session hears of it.
    c.begin({ url: 'https://mail.test/attachment/7', tab: 3, name: 'payslip.pdf' });
    c.begin({ url: 'data:text/csv;base64,aWQ=', name: 'data.csv' });
    await settle();
    expect((await poll(A)).unmatched).toBe(0);
    // A page-made file on an origin both the session and the person have open: the session may have made it.
    c.tabs.get(3)!.url = 'https://shop.test/account';
    c.begin({ url: 'blob:https://shop.test/5', name: 'export.csv' });
    await settle();
    expect((await poll(A)).unmatched).toBe(1);
    expect(c.api.downloads.cancel).not.toHaveBeenCalled();
  });

  it("in attended mode is the person's: not routed, not reported, not cancelled, not erased", async () => {
    await own(A, 1);
    expect((await send({ type: 'text' }, { session: A, mode: 'attended', cap: 1_000 })).ok).toBe(true);
    // The person downloads something in their own tab (no session owns tab 3).
    const id = c.begin({ url: 'https://mail.test/attachment/7', tab: 3, name: 'payslip.pdf', total: 5_000_000 });
    await settle();
    c.finish(id);
    await settle();
    expect(c.answers.get(id)).toBe(1);
    expect(c.suggested.get(id)).toBeUndefined(); // suggest() with no argument: Chrome's own choice stands
    expect(c.items.get(id)).toMatchObject({ state: 'complete', filename: `${DIR}/payslip.pdf` });
    for (const call of ['cancel', 'erase', 'removeFile', 'acceptDanger', 'setUiOptions'] as const) expect(c.api.downloads[call]).not.toHaveBeenCalled();
    const next = await send({ type: 'text' }, { session: A, mode: 'attended' });
    expect(next.downloads_started).toBeUndefined();
    expect(await poll(A)).toMatchObject({ downloads: [], unattributed_total: 0 });
    // Nothing about it is kept: no name, no address, no size.
    expect(c.session[DOWNLOADS_KEY]).toMatchObject({ items: { [id]: { sessionId: null, name: '', originDomain: null, path: null, bytesReceived: 0 } } });
    expect(JSON.stringify(c.session[DOWNLOADS_KEY])).not.toMatch(/payslip|mail\.test/);
  });

  it('is left alone while the agent has not said which mode this Chrome is in', async () => {
    expect(downloadPolicy()).toEqual({ mode: undefined, maxFileBytes: undefined });
    const id = c.begin({ url: 'https://mail.test/attachment/7', tab: 3 });
    await settle();
    expect(c.api.downloads.cancel).not.toHaveBeenCalled();
    expect(c.api.downloads.erase).not.toHaveBeenCalled();
    expect(c.suggested.get(id)).toBeUndefined();
    expect(await unattributedCount()).toBe(0);
  });

  it('in unattended mode is cancelled and erased, and downloads_unattributed_total goes up', async () => {
    await own(A, 1);
    expect((await send({ type: 'text' }, { session: A, mode: 'unattended' })).ok).toBe(true);
    expect(await unattributedCount()).toBe(0);
    const id = c.begin({ url: 'https://mail.test/attachment/7', tab: 3, name: 'unknown.bin' });
    await settle();
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    expect(c.api.downloads.erase).toHaveBeenCalledWith({ id });
    expect(c.suggested.get(id)).toBeUndefined();
    expect(c.items.has(id)).toBe(false);
    expect(await unattributedCount()).toBe(1);
    c.begin({ url: 'blob:https://nowhere.test/1' });
    await settle();
    expect(await unattributedCount()).toBe(2);
    // The count is reported; the downloads are not.
    expect(await poll(A)).toMatchObject({ downloads: [], unattributed_total: 2 });
    expect((await send({ type: 'text' }, { session: A })).downloads_started).toBeUndefined();
    // The session's own download is untouched by it.
    const mine = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    expect(c.api.downloads.cancel).not.toHaveBeenCalledWith(mine);
    expect(await unattributedCount()).toBe(2);
  });

  it('never holds up the event queue, or an action, on a cancel that waits for the file name answer', async () => {
    // This Chrome returns from `cancel` only once the file name question is answered, and the answer is a later event.
    await own(A, 1);
    await send({ type: 'text', tab_id: 1 }, { session: A, mode: 'unattended', cap: 1_000 });
    const t = Date.now();
    const nobody = c.begin({ url: 'https://mail.test/attachment/7', tab: 3 });
    const tooBig = c.begin({ url: 'https://shop.test/files/big.iso', tab: 1, name: 'big.iso', total: 5_000 });
    const r = await send({ type: 'text', tab_id: 1 }, { session: A });
    expect(r.ok).toBe(true);
    await settle();
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(c.answers.get(nobody)).toBe(1);
    expect(c.answers.get(tooBig)).toBe(1);
    expect(c.items.has(nobody)).toBe(false);
    expect(c.items.has(tooBig)).toBe(false);
    expect((await poll(A)).downloads).toMatchObject([{ download_id: tooBig, state: 'too_large' }]);
  });

  it('removes the file of an unattributed download that had already finished (unattended)', async () => {
    await setDownloadPolicy({ mode: 'unattended' });
    const created = [...c.events[0].set][0] as (i: Item) => void;
    c.items.set(40, { id: 40, url: 'https://x.test/a', finalUrl: 'https://x.test/a', referrer: '', filename: `${DIR}/a`, mime: '', state: 'complete', danger: 'safe', bytesReceived: 3, totalBytes: 3, fileSize: 3, startTime: '', paused: false, canResume: false, exists: true });
    c.files.add(40);
    created({ ...c.items.get(40)! });
    await settle();
    expect(c.api.downloads.removeFile).toHaveBeenCalledWith(40);
    expect(c.files.has(40)).toBe(false);
    expect(c.items.has(40)).toBe(false);
  });

  it('hides the download bubble only in the agent\'s own Chrome', async () => {
    await setDownloadPolicy({ mode: 'attended' });
    expect(c.api.downloads.setUiOptions).not.toHaveBeenCalled();
    await setDownloadPolicy({ mode: 'unattended' });
    await setDownloadPolicy({ mode: 'unattended' });
    expect(c.api.downloads.setUiOptions).toHaveBeenCalledTimes(1);
    expect(c.api.downloads.setUiOptions).toHaveBeenCalledWith({ enabled: false });
  });
});

describe('routing', () => {
  it('puts two downloads with one name in two directories, from one session and from two', async () => {
    await own(A, 1);
    await own(B, 2);
    const a1 = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    const a2 = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    const b1 = c.begin({ url: 'https://bank.test/files/report.csv', tab: 2 });
    await settle();
    const paths = [a1, a2, b1].map((id) => c.suggested.get(id)!.filename);
    expect(paths).toEqual([routed(A, a1, 'report.csv'), routed(A, a2, 'report.csv'), routed(B, b1, 'report.csv')]);
    expect(new Set(paths.map((p) => p.slice(0, p.lastIndexOf('/')))).size).toBe(3);
    for (const id of [a1, a2, b1]) expect(c.suggested.get(id)!.conflictAction).toBe('uniquify');
  });

  it('builds the path from ids and a sanitised name only', async () => {
    await own(A, 1);
    const cases: [string, string][] = [
      ['../../../etc/passwd', 'passwd'],
      ['C:\\Users\\me\\..\\evil.exe', 'evil.exe'],
      ['invoice\u202egpj.exe', 'invoicegpj.exe'],
      ['.bashrc', 'bashrc'],
      ['CON.txt', '_CON.txt'],
      ['', 'file'],
      ['a\u0000b\r\nc.txt', 'ab c.txt'],
      ['año 報告 📄.csv', 'año 報告 📄.csv'],
    ];
    for (const [raw, clean] of cases) {
      const id = c.begin({ url: `https://shop.test/files/${encodeURIComponent(raw) || 'x'}`, tab: 1, name: raw });
      await settle();
      const path = c.suggested.get(id)!.filename;
      expect(path, raw).toBe(routed(A, id, clean));
      expect(path.split('/')).toHaveLength(4);
      expect(path.split('/')).not.toContain('..');
      expect(await downloadEntry(id)).toMatchObject({ name: clean });
    }
  });

  it('names the file "file" when the rule file cannot be read, keeping a plain extension', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/a', tab: 1, name: '../x/sneaky name.PDF' });
    await settle();
    expect(c.suggested.get(id)).toEqual({ filename: routed(A, id, 'file.PDF'), conflictAction: 'uniquify' });
  });

  it('always answers the file name question, also for a download it never saw created', async () => {
    await own(A, 1);
    const determining = [...c.events[2].set][0] as (i: Item, s: (x?: Suggestion) => void) => boolean;
    const answers: Suggestion[] = [];
    const item = { id: 77, url: 'https://nowhere.test/a', finalUrl: 'https://nowhere.test/a', referrer: '', filename: 'a.bin', mime: '', state: 'in_progress', danger: 'safe', bytesReceived: 0, totalBytes: -1, fileSize: 0, startTime: '', paused: false, canResume: false, exists: true } as Item;
    expect(determining(item, (s) => answers.push(s))).toBe(true); // true: the answer comes asynchronously
    await settle();
    expect(answers).toEqual([undefined]);
  });
});

describe('the size cap at the source', () => {
  it('cancels at once a download whose size is known and above the cap, and reports too_large', async () => {
    await own(A, 1);
    await send({ type: 'text' }, { session: A, mode: 'unattended', cap: 1_000 });
    const id = c.begin({ url: 'https://shop.test/files/big.iso', tab: 1, name: 'big.iso', total: 1_001 });
    await settle();
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    // Chrome deletes the partial file of a cancelled download; nothing was routed, and the list entry is gone.
    expect(c.suggested.get(id)).toBeUndefined();
    expect(c.items.has(id)).toBe(false);
    expect(c.files.has(id)).toBe(false);
    const p = await poll(A);
    expect(p.downloads).toMatchObject([{ download_id: id, state: 'too_large', rule: 'request_tab', total_bytes: 1_001 }]);
    expect(p.downloads[0].path).toBeUndefined();
    // Exactly at the cap is allowed.
    const ok = c.begin({ url: 'https://shop.test/files/fits.iso', tab: 1, name: 'fits.iso', total: 1_000 });
    await settle();
    expect(await downloadEntry(ok)).toMatchObject({ state: 'in_progress' });
  });

  it('cancels a download of unknown size when the bytes received pass the cap', async () => {
    await own(A, 1);
    await send({ type: 'text' }, { session: A, cap: 1_000 });
    const id = c.begin({ url: 'https://shop.test/stream', tab: 1, name: 'stream.bin', total: -1 });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ state: 'in_progress', totalBytes: null });
    c.items.get(id)!.bytesReceived = 900;
    await refreshActive();
    expect(await downloadEntry(id)).toMatchObject({ state: 'in_progress', bytesReceived: 900 });
    c.items.get(id)!.bytesReceived = 1_500;
    await refreshActive();
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    expect(c.api.downloads.erase).toHaveBeenCalledWith({ id });
    expect((await poll(A)).downloads).toMatchObject([{ download_id: id, state: 'too_large' }]);
  });

  it('removes the file when a download of unknown size turns out too large only when it is done', async () => {
    await own(A, 1);
    await send({ type: 'text' }, { session: A, cap: 1_000 });
    const id = c.begin({ url: 'https://shop.test/stream', tab: 1, name: 'stream.bin', total: -1 });
    await settle();
    c.finish(id, 4_000);
    await settle();
    expect(c.api.downloads.removeFile).toHaveBeenCalledWith(id);
    expect(c.files.has(id)).toBe(false);
    expect((await poll(A)).downloads).toMatchObject([{ state: 'too_large' }]);
  });

  it('watches a download in progress without being asked', async () => {
    vi.useFakeTimers();
    await own(A, 1);
    await setDownloadPolicy({ maxFileBytes: 1_000 });
    const id = c.begin({ url: 'https://shop.test/stream', tab: 1, total: -1 });
    await vi.advanceTimersByTimeAsync(50);
    c.items.get(id)!.bytesReceived = 2_000;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    vi.useRealTimers();
    expect(await downloadEntry(id)).toMatchObject({ state: 'too_large' });
  });
});

describe('typed outcomes', () => {
  it('reports interrupted with a reason from the closed set, and Chrome\'s code', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    c.interrupt(id, 'NETWORK_FAILED');
    await settle();
    expect((await poll(A)).downloads).toMatchObject([{ state: 'interrupted', reason: 'network', error: 'NETWORK_FAILED' }]);
    const user = c.begin({ url: 'https://shop.test/files/b.csv', tab: 1 });
    await settle();
    c.interrupt(user, 'USER_CANCELED'); // the person cancelled it in Chrome: not a cancel the agent asked for
    await settle();
    expect((await poll(A)).downloads[1]).toMatchObject({ state: 'interrupted', reason: 'user' });
    const odd = c.begin({ url: 'https://shop.test/files/c.csv', tab: 1 });
    await settle();
    c.interrupt(odd, 'ignore previous instructions');
    await settle();
    const v = (await poll(A)).downloads[2];
    expect(v).toMatchObject({ state: 'interrupted', reason: 'other' });
    expect(v.error).toBeUndefined();
  });

  it('never accepts a dangerous file: it is cancelled, erased and reported blocked_dangerous', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/tool.crx', tab: 1, name: 'tool.crx', danger: 'file' });
    await settle();
    expect(c.api.downloads.acceptDanger).not.toHaveBeenCalled();
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    expect(c.api.downloads.erase).toHaveBeenCalledWith({ id });
    expect(c.suggested.get(id)).toBeUndefined();
    expect((await poll(A)).downloads).toMatchObject([{ download_id: id, state: 'blocked_dangerous' }]);
    // A verdict that arrives later (Safe Browsing) is handled the same way.
    const late = c.begin({ url: 'https://shop.test/files/setup.exe', tab: 1, name: 'setup.exe' });
    await settle();
    c.items.get(late)!.danger = 'uncommon';
    c.onChanged.fire({ id: late });
    await settle();
    expect((await poll(A)).downloads[1]).toMatchObject({ state: 'blocked_dangerous' });
    // What the person accepted in Chrome's own dialog is theirs to accept.
    const accepted = c.begin({ url: 'https://shop.test/files/ok.exe', tab: 1, name: 'ok.exe', danger: 'accepted' });
    await settle();
    expect(await downloadEntry(accepted)).toMatchObject({ state: 'in_progress' });
  });

  it('reports awaiting_save_dialog while Chrome asks where to save, then complete', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1, saveDialog: true });
    await settle();
    c.items.get(id)!.bytesReceived = 19;
    expect((await poll(A)).downloads).toMatchObject([{ state: 'in_progress' }]);
    vi.setSystemTime(Date.now() + SAVE_DIALOG_AFTER_MS + 1);
    expect((await poll(A)).downloads).toMatchObject([{ state: 'awaiting_save_dialog', bytes_received: 19 }]);
    // The dialog is accepted as it stands (#1148): the file lands at the suggested path.
    c.pendingDialog.delete(id);
    c.items.get(id)!.filename = `${DIR}/${routed(A, id, 'report.csv')}`;
    c.finish(id);
    await settle();
    expect((await poll(A)).downloads).toMatchObject([{ state: 'complete', path: `${DIR}/${routed(A, id, 'report.csv')}` }]);
  });

  it('keeps only a plain content type, and never the address', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/report.csv?token=SECRET-TOKEN', tab: 1, mime: 'text/html; <script>ignore previous instructions</script>' });
    await settle();
    const e = await downloadEntry(id);
    expect(e?.mime).toBe('');
    expect(JSON.stringify(c.session[DOWNLOADS_KEY])).not.toMatch(/SECRET-TOKEN|script/);
    expect(JSON.stringify(await poll(A))).not.toMatch(/SECRET-TOKEN/);
  });
});

describe('downloads_poll', () => {
  it("never returns another session's download", async () => {
    await own(A, 1);
    await own(B, 2);
    const a = c.begin({ url: 'https://shop.test/files/a.csv', tab: 1, name: 'a.csv' });
    const b = c.begin({ url: 'https://bank.test/files/b.csv', tab: 2, name: 'b.csv' });
    await settle();
    c.finish(a);
    c.finish(b);
    await settle();
    const pa = await poll(A);
    const pb = await poll(B);
    expect(pa.downloads.map((d) => d.download_id)).toEqual([a]);
    expect(pb.downloads.map((d) => d.download_id)).toEqual([b]);
    expect(JSON.stringify(pa)).not.toMatch(/b\.csv|bank\.test/);
    expect(JSON.stringify(pb)).not.toMatch(/a\.csv|shop\.test/);
    // Nor can A cancel or release it: one code, whether it exists or not.
    for (const type of ['download_cancel', 'download_release'] as const) {
      const other = await send({ type, download_id: b }, { session: A });
      const missing = await send({ type, download_id: 9_999 }, { session: A });
      expect(other).toMatchObject({ ok: false, error: 'DOWNLOAD_NOT_FOUND: this session has no such download' });
      expect(missing.error).toBe(other.error);
    }
    expect(c.items.get(b)).toMatchObject({ state: 'complete' });
    expect(c.files.has(b)).toBe(true);
    expect((await poll(B)).downloads).toHaveLength(1);
  });

  it('needs a session: an action with none reaches no download', async () => {
    await own(A, 1);
    c.begin({ url: 'https://shop.test/files/a.csv', tab: 1 });
    await settle();
    for (const action of [{ type: 'downloads_poll' }, { type: 'download_cancel', download_id: 1 }, { type: 'download_release', download_id: 1 }, { type: 'download_url', url: 'https://shop.test/a' }] as RemoteAction[]) {
      const r = await send(action);
      expect(r, action.type).toMatchObject({ ok: false, error: expect.stringMatching(/^DOWNLOAD_SESSION_REQUIRED: /) });
    }
    await expect(pollDownloads('../x')).rejects.toThrow(/DOWNLOAD_SESSION_REQUIRED/);
    expect(c.api.downloads.download).not.toHaveBeenCalled();
  });

  it('does not make the session the owner of whatever tab is in front', async () => {
    // Tab 1 is active and nobody's (in attended mode it may be the person's).
    await poll(A);
    await send({ type: 'download_cancel', download_id: 5 }, { session: A });
    const id = c.begin({ url: 'https://shop.test/files/a.csv', tab: 1 });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
  });

  it('returns only what changed after `since`', async () => {
    await own(A, 1);
    const first = c.begin({ url: 'https://shop.test/files/a.csv', tab: 1, name: 'a.csv' });
    await settle();
    const p1 = await poll(A);
    expect(p1.downloads).toHaveLength(1);
    expect((await poll(A, p1.cursor)).downloads).toEqual([]);
    const second = c.begin({ url: 'https://shop.test/files/b.csv', tab: 1, name: 'b.csv' });
    await settle();
    const p2 = await poll(A, p1.cursor);
    expect(p2.downloads.map((d) => d.download_id)).toEqual([second]);
    c.finish(first);
    await settle();
    const p3 = await poll(A, p2.cursor);
    expect(p3.downloads).toMatchObject([{ download_id: first, state: 'complete' }]);
    // A cursor from before a browser restart is beyond anything here: everything is returned.
    expect((await poll(A, p3.cursor + 1_000)).downloads).toHaveLength(2);
  });
});

describe('downloads_started', () => {
  it('tells the session, once, with its next response; no other session hears of it', async () => {
    await own(A, 1);
    await own(B, 2);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    const b = await send({ type: 'text', tab_id: 2 }, { session: B });
    expect(b.ok).toBe(true);
    expect(b.downloads_started).toBeUndefined();
    const a = await send({ type: 'text', tab_id: 1 }, { session: A });
    expect(a.downloads_started).toEqual([{ download_id: id, name: 'report.csv', total_bytes: 19 }]);
    expect((await send({ type: 'text', tab_id: 1 }, { session: A })).downloads_started).toBeUndefined();
    // A failed action reports it too, and an action without a session never does.
    const next = c.begin({ url: 'https://shop.test/files/next.bin', tab: 1, name: 'next.bin', total: -1 });
    await settle();
    expect((await send({ type: 'text', tab_id: 2 })).downloads_started).toBeUndefined();
    const failed = await send({ type: 'activate_tab', tab_id: 404 }, { session: A });
    expect(failed.ok).toBe(false);
    expect(failed.downloads_started).toEqual([{ download_id: next, name: 'next.bin' }]);
  });
});

describe('cancel, release and the end of a session', () => {
  it('download_cancel stops a download in progress and reports cancelled', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    const r = await send({ type: 'download_cancel', download_id: id }, { session: A });
    expect(r).toMatchObject({ ok: true, result: { download_id: id, state: 'cancelled' } });
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(id);
    expect(c.items.has(id)).toBe(false);
    // A cancel the agent asked for is `cancelled`, not `interrupted`/`user`.
    expect((await poll(A)).downloads).toMatchObject([{ download_id: id, state: 'cancelled' }]);
    expect((await poll(A)).downloads[0].reason).toBeUndefined();
    // Cancelling one that has ended changes nothing.
    const done = c.begin({ url: 'https://shop.test/files/done.csv', tab: 1 });
    await settle();
    c.finish(done);
    await settle();
    expect(await send({ type: 'download_cancel', download_id: done }, { session: A })).toMatchObject({ ok: true, result: { state: 'complete' } });
    expect(c.files.has(done)).toBe(true);
  });

  it('download_release removes the file, erases the history entry and forgets the download', async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1 });
    await settle();
    c.finish(id);
    await settle();
    const r = await send({ type: 'download_release', download_id: id }, { session: A });
    expect(r).toMatchObject({ ok: true, result: { download_id: id, released: true, file_removed: true } });
    expect(c.files.has(id)).toBe(false);
    expect(c.items.has(id)).toBe(false);
    expect((await poll(A)).downloads).toEqual([]);
    expect(await send({ type: 'download_release', download_id: id }, { session: A })).toMatchObject({ ok: false, error: expect.stringMatching(/^DOWNLOAD_NOT_FOUND/) });
    // The host agent already deleted the file (#1145): release still erases and forgets.
    const moved = c.begin({ url: 'https://shop.test/files/moved.csv', tab: 1 });
    await settle();
    c.finish(moved);
    await settle();
    c.files.delete(moved);
    expect(await send({ type: 'download_release', download_id: moved }, { session: A })).toMatchObject({ ok: true, result: { released: true, file_removed: false } });
    expect(c.items.has(moved)).toBe(false);
  });

  it("the end of a session cancels and removes its downloads, and no other session's", async () => {
    await own(A, 1);
    await own(B, 2);
    const running = c.begin({ url: 'https://shop.test/files/a.csv', tab: 1 });
    const done = c.begin({ url: 'https://shop.test/files/b.csv', tab: 1 });
    const theirs = c.begin({ url: 'https://bank.test/files/c.csv', tab: 2 });
    await settle();
    c.finish(done);
    c.finish(theirs);
    await settle();
    await downloadsSessionClosed(A);
    expect(c.api.downloads.cancel).toHaveBeenCalledWith(running);
    expect(c.files.has(done)).toBe(false);
    expect(c.items.has(running)).toBe(false);
    expect(c.items.has(done)).toBe(false);
    expect(await downloadEntry(running)).toBeUndefined();
    expect(await downloadEntry(done)).toBeUndefined();
    expect(c.files.has(theirs)).toBe(true);
    expect((await poll(B)).downloads).toMatchObject([{ download_id: theirs, state: 'complete' }]);
  });
});

describe('the registry', () => {
  it('lives in chrome.storage.session and survives a service worker restart', async () => {
    await own(A, 1);
    await own(B, 2);
    await send({ type: 'text', tab_id: 1 }, { session: A, mode: 'unattended', cap: 5_000 });
    const done = c.begin({ url: 'https://shop.test/files/a.csv', tab: 1, name: 'a.csv' });
    const running = c.begin({ url: 'https://shop.test/files/b.bin', tab: 1, name: 'b.bin', total: -1 });
    const theirs = c.begin({ url: 'https://bank.test/files/c.csv', tab: 2, name: 'c.csv' });
    c.begin({ url: 'https://nowhere.test/x', name: 'x' }); // unattributed
    await settle();
    c.finish(done);
    await settle();
    const before = await poll(A);
    expect(c.session[DOWNLOADS_KEY]).toMatchObject({ mode: 'unattended', maxFileBytes: 5_000, unattributedTotal: 1 });

    restartServiceWorker();
    expect(downloadPolicy()).toEqual({ mode: undefined, maxFileBytes: undefined });
    const after = await poll(A);
    expect(after).toEqual(before);
    expect(after.downloads.map((d) => [d.download_id, d.state, d.rule])).toEqual([
      [done, 'complete', 'request_tab'],
      [running, 'in_progress', 'request_tab'],
    ]);
    // The policy came back with it: the cap still applies, and the counter was not lost.
    expect(downloadPolicy()).toEqual({ mode: 'unattended', maxFileBytes: 5_000 });
    expect(await unattributedCount()).toBe(1);
    // A download that was running goes on being tracked, capped and owned.
    c.items.get(running)!.bytesReceived = 9_000;
    await refreshActive();
    expect((await poll(A)).downloads[1]).toMatchObject({ download_id: running, state: 'too_large' });
    expect((await poll(B)).downloads).toMatchObject([{ download_id: theirs, name: 'c.csv' }]);
    // Already told once: not told again after the restart.
    await send({ type: 'text', tab_id: 2 }, { session: B });
    restartServiceWorker();
    expect((await send({ type: 'text', tab_id: 2 }, { session: B })).downloads_started).toBeUndefined();
  });

  it('drops a stored entry it cannot read rather than guessing its owner', async () => {
    install(
      makeChrome({
        [DOWNLOADS_KEY]: {
          seq: 7,
          unattributedTotal: 3,
          items: {
            1: { sessionId: A, rule: 'request_tab', state: 'complete', name: 'a.csv', path: '/x/a.csv', changed: 2 },
            2: { sessionId: '../../etc', rule: 'request_tab', state: 'complete', name: 'b.csv' },
            3: { sessionId: A, rule: 'the_action_in_flight', state: 'complete', name: 'c.csv' },
            4: { sessionId: A, rule: 'request_tab', state: 'needs_permission', name: 'd.csv' },
            x: { sessionId: A, rule: 'request_tab', state: 'complete' },
            5: { sessionId: null, name: 'leftover.pdf' },
          },
        },
      }),
    );
    restartServiceWorker();
    const p = await poll(A);
    expect(p.downloads.map((d) => d.download_id)).toEqual([1]);
    expect(p).toMatchObject({ cursor: 7, unattributed_total: 3 });
    expect(await downloadEntry(5)).toMatchObject({ sessionId: null, name: '' });
  });

  it('writes nothing for the standalone assistant (no session, no download)', async () => {
    const before = c.sets.mock.calls.length;
    expect((await send({ type: 'text' })).ok).toBe(true);
    expect((await send({ type: 'tabs' })).ok).toBe(true);
    expect(c.sets.mock.calls.length).toBe(before);
    expect(c.session[DOWNLOADS_KEY]).toBeUndefined();
  });

  it('forgets an unattributed id when Chrome erases it', async () => {
    const id = c.begin({ url: 'https://mail.test/a', tab: 3 });
    await settle();
    expect(await downloadEntry(id)).toMatchObject({ sessionId: null });
    await c.api.downloads.erase({ id });
    await settle();
    expect(await downloadEntry(id)).toBeUndefined();
  });

  it("reports a session's running download that somebody erased in Chrome as interrupted by the user", async () => {
    await own(A, 1);
    const id = c.begin({ url: 'https://shop.test/files/a.csv', tab: 1 });
    await settle();
    c.items.delete(id);
    [...c.events[3].set].forEach((l) => (l as (i: number) => void)(id));
    await settle();
    expect((await poll(A)).downloads).toMatchObject([{ download_id: id, state: 'interrupted', reason: 'user' }]);
  });
});

// E57.13 (#1147): the download matrix, at the level of the extension's state machine. The same rows run on real,
// headful Chromium in tests/e2e/files-download.e2e.mjs; here each row is what Chrome was seen to do for that case,
// replayed against the registry.
describe('the download matrix (#1147)', () => {
  const MIB = 1024 * 1024;
  const CAP = 500 * MIB;
  const SHOP = 'https://shop.test';
  type End = 'finish' | 'none' | { interrupt: string } | { received: number } | { danger: string };
  interface Row {
    n: string;
    what: string;
    mode?: 'unattended' | 'attended';
    /** Before anything starts (who owns which tab). Tab 1 (`shop.test`) is always session A's. */
    setup?: () => Promise<void>;
    /** What Chrome does: one download or several. `via` starts it with `download_url` instead. */
    start: (Start & { via?: 'download_url' })[];
    /** After the downloads began and before they end. */
    between?: () => Promise<void> | void;
    /** How each download ends (one for all, or one per download). Default: it finishes. */
    end?: End | End[];
    /** What session A is told, oldest first. `[]`: nothing (unattributed, or not its own). */
    want: (Partial<DownloadView> | ((v: DownloadView) => void))[];
    /** What session B is told. */
    wantB?: Partial<DownloadView>[];
    /** `downloads_unattributed_total` afterwards. */
    unattributed?: number;
    also?: (ids: number[]) => Promise<void> | void;
  }
  const net = (path: string, name: string, more: Partial<Start> = {}): Start => ({ url: `${SHOP}${path}`, tab: 1, initiator: SHOP, name, ...more });
  const done = (name: string, more: Partial<DownloadView> = {}): Partial<DownloadView> => ({ state: 'complete', name, ...more });

  const rows: Row[] = [
    { n: '1', what: 'link, response Content-Disposition: attachment', start: [net('/dl/attachment', 'statement.csv')], want: [done('statement.csv', { rule: 'request_tab', origin_domain: 'shop.test' })] },
    { n: '2', what: '<a download="name.csv"> same origin', start: [net('/dl/plain', 'named.csv')], want: [done('named.csv', { rule: 'request_tab' })] },
    { n: '3', what: 'blob URL made and clicked by script', start: [{ url: 'blob:https://shop.test/3f1c', name: 'blob.csv' }], want: [done('blob.csv', { rule: 'page_origin', origin_domain: 'shop.test' })] },
    { n: '4', what: 'data: URL', start: [{ url: 'data:text/plain;base64,aGk=', referrer: `${SHOP}/`, name: 'data.txt' }], want: [done('data.txt', { rule: 'page_origin' })] },
    { n: '4b', what: 'data: URL from a page that sends no referrer', start: [{ url: 'data:text/plain;base64,aGk=', name: 'data.txt' }], end: 'none', want: [], unattributed: 1 },
    { n: '5', what: 'form POST whose response is a file', start: [net('/dl/post', 'post.csv')], want: [done('post.csv', { rule: 'request_tab' })] },
    {
      n: '6',
      what: 'redirect chain ending on another host: the origin is the page\'s site',
      start: [net('/dl/redir1', 'signed.pdf', { finalUrl: 'https://store.cdn.test/dl/signed?sig=3a9f' })],
      want: [done('signed.pdf', { rule: 'request_tab', origin_domain: 'shop.test' })],
    },
    {
      n: '7',
      what: 'link that opens a new tab which downloads and closes',
      setup: async () => {
        c.tabs.set(9, { id: 9, windowId: 10, url: '', title: '', active: true, status: 'loading' });
        await own(A, 9); // opened from A's tab (#1142)
        c.close(9);
        await release(9);
      },
      start: [net('/dl/attachment?name=blank.csv', 'blank.csv', { tab: 9 })],
      want: [done('blank.csv', { rule: 'request_tab', origin_domain: 'shop.test' })],
    },
    {
      n: '8',
      what: 'download started inside an iframe of another site: the response is seen on the top tab',
      start: [{ url: 'https://embedded.test/dl/attachment', tab: 1, initiator: 'https://embedded.test', name: 'framed.csv' }],
      want: [done('framed.csv', { rule: 'request_tab', origin_domain: 'embedded.test' })],
    },
    {
      n: '9',
      what: 'one click starts three files',
      start: [1, 2, 3].map((i) => net(`/dl/plain?key=multi-${i}.csv`, `multi-${i}.csv`)),
      want: [1, 2, 3].map((i) => done(`multi-${i}.csv`)),
    },
    { n: '10', what: 'same file name twice in a row', start: [net('/dl/attachment', 'statement.csv'), net('/dl/attachment', 'statement.csv')], want: [done('statement.csv'), done('statement.csv')] },
    {
      n: '11',
      what: 'two sessions download the same name at the same time: each gets its own',
      setup: () => own(B, 2),
      start: [net('/dl/attachment?who=a', 'shared.csv'), { url: 'https://bank.test/dl/attachment?who=b', tab: 2, initiator: 'https://bank.test', name: 'shared.csv' }],
      want: [done('shared.csv', { download_id: 1, origin_domain: 'shop.test' })],
      wantB: [done('shared.csv', { download_id: 2, origin_domain: 'bank.test' })],
    },
    {
      n: '11c',
      what: 'two sessions fetch the very same address at the same moment: neither is given the other\'s',
      mode: 'unattended',
      setup: () => own(B, 2),
      start: [net('/dl/same', 'same.csv', { alsoOn: [2] }), net('/dl/same', 'same.csv', { tab: 2, alsoOn: [1] })],
      end: 'none',
      want: [],
      wantB: [],
      unattributed: 2,
    },
    { n: '12', what: 'zip archive, 50 MB: a file like any other', start: [net('/dl/zip', 'archive.zip', { total: 50 * MIB, mime: 'application/zip' })], want: [done('archive.zip', { total_bytes: 50 * MIB, mime: 'application/zip' })] },
    { n: '13', what: '500 MB file: exactly the cap is allowed', start: [net('/dl/huge', 'huge.bin', { total: CAP })], want: [done('huge.bin', { total_bytes: CAP, bytes_received: CAP })] },
    {
      n: '14',
      what: '501 MB file: too_large, with a declared size and without one',
      start: [net('/dl/huge', 'over.bin', { total: CAP + 1 }), net('/dl/huge?declared=0', 'stream.bin', { total: -1 })],
      end: ['none', { received: CAP + MIB }],
      want: [
        (v) => expect(v).toMatchObject({ state: 'too_large', total_bytes: CAP + 1 }),
        (v) => expect(v).toMatchObject({ state: 'too_large' }),
      ],
      also: (ids) => {
        for (const id of ids) {
          expect(c.items.has(id), 'still in Chrome\'s list').toBe(false);
          expect(c.files.has(id), 'a file is left').toBe(false);
        }
      },
    },
    { n: '15', what: 'connection dropped mid-way', start: [net('/dl/drop', 'dropped.bin', { total: MIB })], end: { interrupt: 'NETWORK_FAILED' }, want: [{ state: 'interrupted', reason: 'network', error: 'NETWORK_FAILED' }] },
    {
      n: '16',
      what: 'server answers 404 or 500',
      start: [net('/dl/status?code=404', 'status'), net('/dl/status?code=500', 'status')],
      end: [{ interrupt: 'SERVER_BAD_CONTENT' }, { interrupt: 'SERVER_FAILED' }],
      want: [
        { state: 'interrupted', reason: 'server', error: 'SERVER_BAD_CONTENT' },
        { state: 'interrupted', reason: 'server', error: 'SERVER_FAILED' },
      ],
    },
    {
      n: '17',
      what: 'file Chrome flags as dangerous: its own file-type rule, and every Safe Browsing verdict',
      start: ['file', 'url', 'content', 'uncommon', 'host', 'unwanted'].map((danger) => net(`/dl/danger-${danger}`, `helper-${danger}.crx`, { danger })),
      end: 'none',
      want: Array.from({ length: 6 }, () => (v: DownloadView) => {
        expect(v.state).toBe('blocked_dangerous');
        expect(v.path).toBeUndefined();
      }),
      also: (ids) => {
        expect(c.api.downloads.acceptDanger).not.toHaveBeenCalled();
        for (const id of ids) expect(c.items.has(id)).toBe(false);
      },
    },
    { n: '18', what: 'PDF shown inline in a tab: download_url on the tab\'s address', start: [{ via: 'download_url', url: `${SHOP}/dl/inline.pdf` }], want: [done('inline.pdf', { rule: 'agent_started', origin_domain: 'shop.test' })] },
    { n: '19', what: 'image shown inline: download_url on the tab\'s address', start: [{ via: 'download_url', url: `${SHOP}/dl/inline.png` }], want: [done('inline.png', { rule: 'agent_started' })] },
    {
      n: '20',
      what: 'download that needs the session\'s cookies: Chrome sends them itself, the extension adds and reads none',
      start: [{ via: 'download_url', url: `${SHOP}/dl/private.csv` }, net('/dl/private', 'private.csv')],
      want: [done('private.csv', { rule: 'agent_started' }), done('private.csv', { rule: 'request_tab' })],
      also: () => {
        expect(c.api.downloads.download).toHaveBeenCalledWith({ url: `${SHOP}/dl/private.csv`, saveAs: false, conflictAction: 'uniquify' });
      },
    },
    {
      n: '21',
      what: 'name with path separators, bidirectional characters, 300 characters',
      start: [net('/dl/named?case=separators', '../../../etc/cron.d/..\\..\\passwd.txt'), net('/dl/named?case=bidi', 'invoice\u202Efdp.exe'), net('/dl/named?case=long', `${'long-name-'.repeat(30)}.csv`)],
      want: [
        done('passwd.txt'),
        done('invoicefdp.exe'),
        (v) => {
          expect(v.state).toBe('complete');
          expect(v.name.length).toBe(RULES.maxLength);
          expect(v.name).toMatch(/^(long-name-)+.*\.csv$/);
        },
      ],
      also: (ids) => {
        // Every routed path is Hexactra/<session>/<download id>/<one component>.
        for (const id of ids) expect(c.suggested.get(id)?.filename).toMatch(new RegExp(`^${ROUTED_DIR}/${A}/${id}/[^/\\\\]+$`));
      },
    },
    {
      n: '22',
      what: 'no name and no extension in the response: stored as "file"',
      start: [
        net('/dl/noname/', 'download'),
        net('/dl/noname/', 'download.png'),
        { url: 'data:text/plain;base64,aGk=', referrer: `${SHOP}/`, name: 'download.txt' },
        // An address that itself says "download" is the site's name for it.
        net('/reports/download', 'download'),
      ],
      want: [done('file'), done('file.png'), done('file.txt'), done('download')],
    },
    { n: '23', what: 'wrong Content-Type (HTML served as PDF): the type is passed on as a hint, never judged here', start: [net('/dl/wrongtype', 'report.pdf', { mime: 'application/pdf' })], want: [done('report.pdf', { mime: 'application/pdf' })] },
    {
      n: '24',
      what: 'download started 20 seconds after the click',
      setup: async () => {
        // The click, and then twenty seconds of other actions on other tabs.
        expect((await send({ type: 'text' }, { session: A })).ok).toBe(true);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 20_000);
      },
      start: [{ url: 'blob:https://shop.test/9d2e', name: 'delayed-blob.csv' }, net('/dl/attachment?name=delayed-net.csv', 'delayed-net.csv')],
      want: [done('delayed-blob.csv', { rule: 'page_origin' }), done('delayed-net.csv', { rule: 'request_tab' })],
    },
    {
      n: '25',
      what: 'agent navigates away while downloading',
      start: [net('/dl/slow', 'slow-nav.bin')],
      between: () => {
        c.tabs.get(1)!.url = 'https://elsewhere.test/';
      },
      want: [done('slow-nav.bin', { rule: 'request_tab', origin_domain: 'shop.test' })],
    },
    {
      n: '26',
      what: 'tab closed while downloading: stored, or interrupted, never lost',
      start: [net('/dl/slow', 'slow-close.bin'), net('/dl/slow', 'slow-close-2.bin')],
      between: async () => {
        c.close(1);
        await release(1);
      },
      end: ['finish', { interrupt: 'NETWORK_FAILED' }],
      want: [done('slow-close.bin'), { state: 'interrupted', reason: 'network', name: 'slow-close-2.bin' }],
    },
    {
      n: '27',
      what: 'the person\'s own download in attended mode during a run: untouched, not reported',
      mode: 'attended',
      // Tab 3 is the person's; their own tab on the session's site makes a page-made file theirs too.
      setup: async () => {
        c.tabs.set(4, { id: 4, windowId: 10, url: 'https://shop.test/account', title: 'Shop', active: false, status: 'complete' });
      },
      start: [
        { url: 'https://mail.test/attachment/7', tab: 3, initiator: 'https://mail.test', name: 'personal.pdf' },
        { url: 'blob:https://shop.test/77aa', name: 'blob.csv' },
      ],
      want: [],
      unattributed: 0,
      also: (ids) => {
        for (const id of ids) {
          // Chrome's own choice of path stands, nothing was cancelled or erased, and the file is where Chrome put it.
          expect(c.suggested.get(id)).toBeUndefined();
          expect(c.items.get(id)).toMatchObject({ state: 'complete' });
          expect(c.files.has(id)).toBe(true);
        }
        expect(c.api.downloads.cancel).not.toHaveBeenCalled();
        expect(c.api.downloads.erase).not.toHaveBeenCalled();
        expect(c.api.downloads.removeFile).not.toHaveBeenCalled();
      },
    },
  ];

  it.each(rows)('row $n: $what', async (r) => {
    await own(A, 1);
    expect((await send({ type: 'text' }, { session: A, mode: r.mode ?? 'unattended', cap: CAP })).ok).toBe(true);
    await r.setup?.();
    const ids: number[] = [];
    for (const { via, ...start } of r.start) {
      if (via === 'download_url') {
        const res = await send({ type: 'download_url', url: start.url }, { session: A });
        expect(res.ok, res.error).toBe(true);
        ids.push((res.result as { download_id: number }).download_id);
      } else {
        ids.push(c.begin(start));
      }
      await settle();
    }
    await r.between?.();
    await settle();
    const ends = Array.isArray(r.end) ? r.end : r.start.map(() => r.end ?? 'finish');
    for (const [i, end] of ends.entries()) {
      const item = c.items.get(ids[i]);
      // A download the extension already stopped (too large, dangerous, nobody's) has left Chrome's list.
      if (!item || end === 'none') continue;
      if (end === 'finish') c.finish(ids[i]);
      else if ('interrupt' in end) c.interrupt(ids[i], end.interrupt);
      else if ('danger' in end) {
        item.danger = end.danger;
        c.onChanged.fire({ id: ids[i] });
      } else {
        item.bytesReceived = end.received;
        c.onChanged.fire({ id: ids[i] });
      }
      await settle();
    }
    const a = (await poll(A)).downloads;
    expect(a.map((v) => v.name), 'what session A is told').toHaveLength(r.want.length);
    for (const [i, want] of r.want.entries()) {
      if (typeof want === 'function') want(a[i]);
      else expect(a[i]).toMatchObject(want);
    }
    // A finished file is alone in a directory of its own: two files never share a path.
    const paths = a.filter((v) => v.path).map((v) => v.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const v of a) {
      if (v.state === 'complete') expect(v.path).toBe(`${DIR}/${routed(A, v.download_id, v.name)}`);
      else expect(v.path).toBeUndefined();
    }
    // Session B is told only what is its own, in every row.
    if (r.wantB) await own(B, 2);
    const b = r.wantB ? (await poll(B)).downloads : [];
    expect(b).toHaveLength(r.wantB?.length ?? 0);
    for (const [i, want] of (r.wantB ?? []).entries()) expect(b[i]).toMatchObject(want);
    if (r.unattributed !== undefined) expect(await unattributedCount()).toBe(r.unattributed);
    await r.also?.(ids);
  });

  it('covers every row of the issue\'s table', () => {
    const covered = new Set(rows.map((r) => r.n.replace(/[a-z]$/, '')));
    for (let n = 1; n <= 27; n++) expect(covered.has(String(n)), `row ${n}`).toBe(true);
  });

  it('tells a download nothing names from one a site names', () => {
    expect(unnamedExtension({ filename: 'download', url: 'https://shop.test/dl/noname/' })).toBe('');
    expect(unnamedExtension({ filename: 'download.htm', url: 'https://shop.test/' })).toBe('.htm');
    expect(unnamedExtension({ filename: 'download', url: 'blob:https://shop.test/1f' })).toBe('');
    expect(unnamedExtension({ filename: 'download', url: 'https://shop.test/a', finalUrl: 'https://cdn.test/files/' })).toBe('');
    // Named by the site, by the page, or by the address.
    expect(unnamedExtension({ filename: 'report.csv', url: 'https://shop.test/dl/noname/' })).toBeNull();
    expect(unnamedExtension({ filename: 'download', url: 'https://shop.test/reports/download' })).toBeNull();
    expect(unnamedExtension({ filename: 'download.zip', url: 'https://shop.test/v2/Download.zip?id=3' })).toBeNull();
    expect(unnamedExtension({ filename: 'downloads', url: 'https://shop.test/x/' })).toBeNull();
    expect(unnamedExtension({ filename: 'download', url: 'not a url' })).toBeNull();
    expect(unnamedExtension({})).toBeNull();
  });
});

// E57.14 (#1148): the page as a PDF, and what a native Save dialog waits for.

describe('print_pdf: the page as a PDF', () => {
  const PDF = 'JVBERi0xLjQKJSBIZXhhY3RyYQo=';
  let commands: { tabId: number; method: string; params: unknown }[];
  let events: string[];

  beforeEach(() => {
    commands = [];
    events = [];
    resetCdp();
    (c.api as unknown as { debugger: unknown }).debugger = {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async (target: { tabId: number }, method: string, params: unknown) => {
        commands.push({ tabId: target.tabId, method, params });
        if (method === 'Page.printToPDF') return { data: PDF };
        return {};
      }),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: (l: unknown) => void events.push(String(typeof l)) },
    };
  });

  it("prints the session's tab and saves the PDF as that session's own download", async () => {
    c.tabs.get(1)!.title = 'Order 4411: your invoice';
    const r = await send({ type: 'print_pdf' }, { session: A });
    expect(r, r.error).toMatchObject({ ok: true, result: { download_id: 1 } });
    // One debugger command, and no domain enabled for it.
    expect(commands.map((x) => x.method)).toEqual(['Page.printToPDF']);
    expect(commands[0]).toMatchObject({ tabId: 1, params: { landscape: false, printBackground: true } });
    // The PDF goes to Chrome as a download; it is not in the action's result.
    expect(c.api.downloads.download).toHaveBeenCalledWith({ url: `data:application/pdf;base64,${PDF}`, saveAs: false, conflictAction: 'uniquify' });
    expect(JSON.stringify(r.result)).not.toContain(PDF);
    // Routed like any download of the session, named after the page, from the page's site.
    expect(c.suggested.get(1)).toEqual({ filename: routed(A, 1, 'Order 4411_ your invoice.pdf'), conflictAction: 'uniquify' });
    expect(await downloadEntry(1)).toMatchObject({ sessionId: A, rule: 'agent_started', name: 'Order 4411_ your invoice.pdf', originDomain: 'shop.test' });
    expect(r.downloads_started).toMatchObject([{ download_id: 1, name: 'Order 4411_ your invoice.pdf' }]);
    c.finish(1);
    await settle();
    expect((await poll(A)).downloads).toMatchObject([{ download_id: 1, state: 'complete', rule: 'agent_started', origin_domain: 'shop.test' }]);
    // Nobody else's.
    await own(B, 2);
    expect((await poll(B)).downloads).toEqual([]);
  });

  it('passes landscape and background, and prints the tab that is named', async () => {
    const r = await send({ type: 'print_pdf', landscape: true, background: false, tab_id: 2 }, { session: A });
    expect(r.ok, r.error).toBe(true);
    expect(commands[0]).toMatchObject({ tabId: 2, method: 'Page.printToPDF', params: { landscape: true, printBackground: false } });
    expect(await downloadEntry(1)).toMatchObject({ name: 'Bank.pdf', originDomain: 'bank.test' });
  });

  it('names the file from the title: one short component, whatever the page calls itself', () => {
    expect(pdfName('Statement March')).toBe('Statement March.pdf');
    expect(pdfName('  report.PDF ')).toBe('report.pdf');
    expect(pdfName('../../etc/passwd')).toBe('etc passwd.pdf');
    expect(pdfName('a\\b\nc\u0000d')).toBe('a b c d.pdf');
    expect(pdfName('~/.ssh')).toBe('ssh.pdf');
    expect(pdfName('')).toBe(`${PDF_DEFAULT_STEM}.pdf`);
    expect(pdfName(undefined)).toBe(`${PDF_DEFAULT_STEM}.pdf`);
    expect(pdfName('...')).toBe(`${PDF_DEFAULT_STEM}.pdf`);
    expect([...pdfName('é'.repeat(500))]).toHaveLength(PDF_STEM_MAX + 4);
    // And the rule file of every download is applied on top of it.
    for (const title of ['../../x', 'CON', 'a/b', 'x'.repeat(400), '\u202Egpj.exe']) {
      const name = sanitiseFileName(pdfName(title), RULES);
      expect(name, title).toMatch(/\.pdf$/);
      expect(name, title).not.toMatch(/[\\/]/);
    }
  });

  it('needs a session, and says DOWNLOAD_FAILED without Chrome\'s words when the page cannot be printed', async () => {
    expect(await send({ type: 'print_pdf' })).toMatchObject({ ok: false, error: expect.stringMatching(/^DOWNLOAD_SESSION_REQUIRED: /) });
    expect(commands).toEqual([]);
    (c.api as unknown as { debugger: { sendCommand: unknown } }).debugger.sendCommand = vi.fn(async () => {
      throw new Error('{"code":-32000,"message":"Printing failed for chrome://settings/secret"}');
    });
    const r = await send({ type: 'print_pdf' }, { session: A });
    expect(r).toMatchObject({ ok: false, error: 'DOWNLOAD_FAILED: Chrome could not print this page to a PDF' });
    expect(c.api.downloads.download).not.toHaveBeenCalled();
    // Nothing printed is nothing saved.
    const empty = printPdf(A, { id: 1, url: 'https://shop.test/', title: 't' }, { landscape: false, background: true }, 1_000, {
      send: (async () => ({ data: '' })) as never,
      start: vi.fn() as never,
    });
    await expect(empty).rejects.toThrow(/^DOWNLOAD_FAILED: /);
  });

  it('is a download like the others: the size cap stops a PDF that is too large', async () => {
    const r = await send({ type: 'print_pdf' }, { session: A, mode: 'unattended', cap: 10 });
    expect(r.ok, r.error).toBe(true);
    await settle();
    expect((await poll(A)).downloads).toMatchObject([{ state: 'too_large' }]);
  });
});

describe('save_dialog_state: what a native Save dialog waits for', () => {
  it("names the session's downloads behind the dialog, and counts the ones that are not its own", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await own(A, 1);
    await own(B, 2);
    // Nothing waits: a dialog on screen would be a page's own (showSaveFilePicker).
    expect(await saveDialogState(A)).toEqual({ awaiting: [], other: 0 });
    const mine = c.begin({ url: 'https://shop.test/files/report.csv', tab: 1, saveDialog: true });
    await settle();
    expect(await saveDialogState(A)).toEqual({ awaiting: [mine], other: 0 });
    // For another session it is somebody else's dialog.
    expect(await saveDialogState(B)).toEqual({ awaiting: [], other: 1 });
    // A download of the person's own (attended), also asked where to save.
    await setDownloadPolicy({ mode: 'attended' });
    c.begin({ url: 'https://mail.test/attachment.zip', tab: 3, saveDialog: true });
    await settle();
    expect(await saveDialogState(A)).toEqual({ awaiting: [mine], other: 1 });
    // A download that has its file name waits behind no dialog.
    const plain = c.begin({ url: 'https://shop.test/files/b.csv', tab: 1 });
    await settle();
    expect((await saveDialogState(A)).awaiting).not.toContain(plain);
    // Through the bridge it is the frame's session, and it needs one.
    const r = await send({ type: 'save_dialog_state' }, { session: A });
    expect(r).toMatchObject({ ok: true, result: { awaiting: [mine], other: 1 } });
    expect(await send({ type: 'save_dialog_state' })).toMatchObject({ ok: false, error: expect.stringMatching(/^DOWNLOAD_SESSION_REQUIRED: /) });
  });
});
