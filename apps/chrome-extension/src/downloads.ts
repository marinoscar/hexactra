// Download capture (E57.10, #1144; epic E57, #1133).
//
// The extension sees every download in Chrome, decides with certainty which
// fabric session it belongs to (or that it belongs to none), routes an
// attributed one to `Hexactra/<session>/<download id>/<sanitised name>`
// under the profile's download directory, and reports it through four
// actions (`downloads_poll`, `download_url`, `download_cancel`,
// `download_release`). Decision record: docs/decisions/agent-files.md,
// sections 1 to 5, 11 and 12.
//
// The attribution ladder (the first certain rule wins, and is recorded):
//   1. `agent_started`  the item's id is one our own
//                       `chrome.downloads.download` call returned for a
//                       session (a download any extension started otherwise
//                       is nobody's);
//   2. `request_tab`    a response for the item's `url` or `finalUrl` was
//                       seen (`webRequest.onHeadersReceived`) on tabs that
//                       all belong to one session, and on no other tab;
//   3. `page_origin`    a `blob:` URL's origin, or a `data:` URL's referrer,
//                       is shown only in tabs owned by exactly one session:
//                       as a tab's page, in any frame of it, or in either in
//                       the last 15 s; and in no tab that nobody owns (#1157:
//                       a frame of another site, and a page a session that
//                       ended left open, were given to the wrong session on
//                       real Chrome when only top-level pages were compared);
//   -  otherwise        unattributed.
//
// An unattributed download is never reported to a session, never routed and
// never ingested. In unattended mode (nobody but the agent uses that Chrome)
// it is cancelled and erased and `downloads_unattributed_total` goes up; in
// attended mode, and until the agent has said which mode this is, it is left
// entirely alone: it is the person's. Either way the sessions it may have
// been started by are told how many such downloads there were (`unmatched`
// in `downloads_poll`, a count, never a name), so the agent asks again with
// `download_url` instead of waiting (#1157).
//
// No rule uses "the action that was running". Timing only picks between
// responses that already point at the same session.
//
// The extension never carries a file's bytes: Chrome writes the file and the
// host agent reads it from disk (#1145). No CDP domain is enabled. The
// standalone side-panel assistant never names a session, so with no bridge
// this module attributes nothing and writes nothing.
//
// State lives in `chrome.storage.session` (key `hexactra_downloads`): it
// survives a service worker restart and is gone with the browser. What is
// only in memory, and so lost by a restart: the responses seen in the last
// 15 s and the ids of `download_url` calls not yet seen by `onCreated`. A
// download created in exactly that window is unattributed, which is the
// safe side.

import { fallbackFileName, loadFileNameRules, sanitiseFileName, type FileNameRules } from './file-name.js';
import { pageOrigin, readSessionId, sessionOf } from './session-tabs.js';
import { urlAllowed, urlHost } from './site-policy.js';

/** Storage key in `chrome.storage.session`. */
export const DOWNLOADS_KEY = 'hexactra_downloads';

/** The folder, under Chrome's download directory, that holds every routed download. Capital H, in both modes. */
export const ROUTED_DIR = 'Hexactra';

/** How long a seen response can name the tab of a download (headers come first, then `onCreated`). */
export const OBSERVATION_WINDOW_MS = 15_000;
/** Most responses remembered at once. */
export const MAX_OBSERVATIONS = 500;
/** A routed download that still has no file name after this long is waiting for Chrome's native Save dialog. */
export const SAVE_DIALOG_AFTER_MS = 1_500;
/** How often downloads in progress are re-read (bytes received, the size cap). */
export const WATCH_INTERVAL_MS = 1_000;
/** Most downloads remembered; beyond it the oldest finished ones go. */
export const MAX_DOWNLOADS = 1_000;
/** A listener on `onDeterminingFilename` must always answer: after this long it answers with Chrome's own choice. */
export const SUGGEST_TIMEOUT_MS = 5_000;
/** Most `downloads_started` entries on one response. */
export const MAX_DOWNLOADS_STARTED = 50;

// The closed lists (packages/contracts/download-codes.json; the test compares them).
export const DOWNLOAD_STATES = ['in_progress', 'awaiting_save_dialog', 'complete', 'interrupted', 'blocked_dangerous', 'too_large', 'cancelled'] as const;
export const INTERRUPT_REASONS = ['network', 'server', 'disk', 'user', 'blocked', 'other'] as const;
export const ATTRIBUTION_RULES = ['agent_started', 'request_tab', 'page_origin'] as const;
export const DOWNLOAD_ERROR_CODES = ['DOWNLOAD_NOT_FOUND', 'DOWNLOAD_SESSION_REQUIRED', 'DOWNLOAD_FAILED', 'DOWNLOADS_UNAVAILABLE'] as const;

export type DownloadState = (typeof DOWNLOAD_STATES)[number];
export type InterruptReason = (typeof INTERRUPT_REASONS)[number];
export type AttributionRule = (typeof ATTRIBUTION_RULES)[number];
export type DownloadErrorCode = (typeof DOWNLOAD_ERROR_CODES)[number];
/** How the node's Chrome is run, as the host agent says in every frame (`browser_mode`). */
export type BrowserMode = 'unattended' | 'attended';

/** A download action that cannot be done. The message starts with a closed code. */
export class DownloadError extends Error {
  constructor(
    readonly code: DownloadErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

/** One download in the registry. `sessionId` null: unattributed (nothing else is kept about it). */
export interface DownloadEntry {
  sessionId: string | null;
  rule: AttributionRule | null;
  state: DownloadState;
  reason?: InterruptReason;
  /** The sanitised name; empty until Chrome asked for it. */
  name: string;
  mime: string;
  bytesReceived: number;
  totalBytes: number | null;
  startedAt: string;
  /** Where Chrome wrote the file; set when complete. */
  path: string | null;
  /** Chrome's own error code. */
  error: string | null;
  /** The host the file came from. Never the URL. */
  originDomain: string | null;
  /** The registry's change counter when the entry last changed. */
  changed: number;
  /** Reported in a response's `downloads_started`. */
  announced?: boolean;
  /** When the routed path was suggested (ms). */
  routedAt?: number;
  /** Why this extension stopped it. */
  stopped?: 'cancelled' | 'too_large' | 'blocked_dangerous' | 'blocked';
  /** The session's allowed sites when its `download_url` started it. */
  allowed?: string[];
  /** The name the extension itself gave a file it made (the page as a PDF, #1148), before it is sanitised. */
  given?: string;
}

/** A download as `downloads_poll` reports it (`hexactra_core::downloads::DownloadView`). */
export interface DownloadView {
  download_id: number;
  state: DownloadState;
  reason?: InterruptReason;
  rule: AttributionRule;
  name: string;
  mime: string;
  bytes_received: number;
  total_bytes?: number;
  started_at: string;
  path?: string;
  error?: string;
  origin_domain?: string;
  changed: number;
}

export interface DownloadsPollResult {
  downloads: DownloadView[];
  cursor: number;
  unattributed_total: number;
  /** Downloads that were not given to anyone and may have been this session's (it had a tab the evidence pointed at). Cumulative. */
  unmatched: number;
}

export interface DownloadStarted {
  download_id: number;
  name: string;
  total_bytes?: number;
}

interface Stored {
  items: Record<string, DownloadEntry>;
  seq: number;
  unattributedTotal: number;
  /** Per session: `unmatched`. */
  unmatched?: Record<string, number>;
  mode?: BrowserMode;
  maxFileBytes?: number;
}

/** A response seen on a tab. */
interface Observation {
  url: string;
  tabId: number;
  requestId: string;
  at: number;
  /** The tab's session when the response was seen; null: nobody's. */
  session: string | null;
  /** The host of the page (or frame) that made the request, when Chrome named one. */
  initiator: string | null;
  used?: boolean;
}

type Item = chrome.downloads.DownloadItem;
type Suggest = (suggestion?: { filename: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt' }) => void;

let items = new Map<number, DownloadEntry>();
let seq = 0;
let unattributedTotal = 0;
let mode: BrowserMode | undefined;
let maxFileBytes: number | undefined;
let observations: Observation[] = [];
/** Per tab, the page origins its frames committed lately (ms): a page that just left an origin may still make a file from it. */
let recent = new Map<number, Map<string, number>>();
/** Per session, downloads given to nobody that may have been its own. */
let unmatched = new Map<string, number>();
/** `download_url` calls in flight, and the ids they returned, until `onCreated` has seen them. */
let starting = new Set<Promise<unknown>>();
let started = new Map<number, { session: string; allowed: string[]; name?: string; origin?: string | null }>();
let loading: Promise<void> | null = null;
let writing: Promise<void> = Promise.resolve();
let chain: Promise<void> = Promise.resolve();
/** Chrome calls (cancel, remove, erase) running beside the event queue. */
let detached = new Set<Promise<void>>();
let listening = false;
let watcher: ReturnType<typeof setInterval> | undefined;
let uiHidden = false;
let rules: FileNameRules | null | undefined;

function area(): chrome.storage.StorageArea | undefined {
  try {
    return chrome.storage?.session;
  } catch {
    return undefined;
  }
}

function api(): typeof chrome.downloads | undefined {
  try {
    return chrome.downloads;
  } catch {
    return undefined;
  }
}

const ACTIVE = new Set<DownloadState>(['in_progress', 'awaiting_save_dialog']);

function isActive(e: DownloadEntry): boolean {
  return e.sessionId !== null && ACTIVE.has(e.state);
}

function prune() {
  if (items.size <= MAX_DOWNLOADS) return;
  // Unattributed ids first, then finished downloads, oldest first. One in progress is never dropped.
  const order = [...items].sort(([a, x], [b, y]) => Number(x.sessionId !== null) - Number(y.sessionId !== null) || a - b);
  for (const [id, e] of order) {
    if (items.size <= MAX_DOWNLOADS) break;
    if (!isActive(e)) items.delete(id);
  }
}

/** Write the registry; writes are chained so the last state always wins. */
function persist(): Promise<void> {
  const store = area();
  if (!store) return Promise.resolve();
  writing = writing
    .catch(() => undefined)
    .then(async () => {
      prune();
      const data: Stored = { items: {}, seq, unattributedTotal, unmatched: Object.fromEntries(unmatched), mode, maxFileBytes };
      for (const [id, e] of items) data.items[String(id)] = e;
      try {
        await store.set({ [DOWNLOADS_KEY]: data });
      } catch (e) {
        console.warn('Hexactra: cannot save the download registry', e);
      }
    });
  return writing;
}

function readEntry(raw: unknown): DownloadEntry | undefined {
  const e = raw as Partial<DownloadEntry> | null;
  if (!e || typeof e !== 'object') return undefined;
  if (e.sessionId === null) return blank(null, null);
  const sessionId = readSessionId(e.sessionId);
  if (sessionId === undefined) return undefined;
  if (!(ATTRIBUTION_RULES as readonly unknown[]).includes(e.rule) || !(DOWNLOAD_STATES as readonly unknown[]).includes(e.state)) return undefined;
  return { ...blank(sessionId, e.rule as AttributionRule), ...e, sessionId } as DownloadEntry;
}

async function load(): Promise<void> {
  const store = area();
  if (!store) return;
  let data: Partial<Stored> | undefined;
  try {
    data = ((await store.get(DOWNLOADS_KEY)) as Record<string, Partial<Stored> | undefined>)?.[DOWNLOADS_KEY];
  } catch (e) {
    console.warn('Hexactra: cannot read the download registry', e);
    return;
  }
  if (!data || typeof data !== 'object') return;
  for (const [key, raw] of Object.entries(data.items ?? {})) {
    const id = Number(key);
    const e = readEntry(raw);
    if (Number.isInteger(id) && id >= 0 && e && !items.has(id)) items.set(id, e);
  }
  if (typeof data.seq === 'number' && data.seq > seq) seq = data.seq;
  if (typeof data.unattributedTotal === 'number' && data.unattributedTotal > unattributedTotal) unattributedTotal = data.unattributedTotal;
  for (const [key, n] of Object.entries(data.unmatched ?? {})) {
    const session = readSessionId(key);
    if (session !== undefined && typeof n === 'number' && Number.isInteger(n) && n > (unmatched.get(session) ?? 0)) unmatched.set(session, n);
  }
  if (mode === undefined && (data.mode === 'unattended' || data.mode === 'attended')) mode = data.mode;
  if (maxFileBytes === undefined && typeof data.maxFileBytes === 'number' && data.maxFileBytes > 0) maxFileBytes = data.maxFileBytes;
  hideUi();
  watch();
}

/** Resolves once the stored registry is in memory. Every exported call awaits it. */
export function ready(): Promise<void> {
  loading ??= load();
  return loading;
}

/** Run `fn` after every event received before it: events are handled one at a time, in order. */
function enqueue(fn: () => Promise<void>): Promise<void> {
  chain = chain.then(fn).catch((e) => console.warn('Hexactra: download event failed', e));
  return chain;
}

/** Resolves when every download event received so far has been handled. */
function drained(): Promise<void> {
  return chain;
}

/**
 * Run Chrome calls beside the event queue. The queue never waits for Chrome
 * to finish a cancel, a file removal or an erase: if one of them only
 * returned once the download's file name question is answered (the answer is
 * a later event in this queue), awaiting it here would hold every event, and
 * every action's response, until the 5 s answer timeout. Whether Chrome does
 * that was not measured; the queue is built not to depend on it.
 */
function detach(fn: () => Promise<void>): void {
  const p: Promise<void> = fn()
    .catch(() => undefined)
    .finally(() => detached.delete(p));
  detached.add(p);
}

/** Resolves when every download event received so far has been handled and every Chrome call it started has returned. */
export async function settled(): Promise<void> {
  for (;;) {
    await chain;
    if (detached.size === 0) return;
    await Promise.allSettled([...detached]);
  }
}

function blank(sessionId: string | null, rule: AttributionRule | null): DownloadEntry {
  return { sessionId, rule, state: 'in_progress', name: '', mime: '', bytesReceived: 0, totalBytes: null, startedAt: '', path: null, error: null, originDomain: null, changed: 0 };
}

function touch(e: DownloadEntry) {
  e.changed = ++seq;
}

/** Chrome's `DownloadItem.error` as one of the closed reasons (decision record, section 12). */
export function interruptReason(error: string | undefined | null): InterruptReason {
  const code = String(error ?? '');
  if (code.startsWith('NETWORK_')) return 'network';
  if (code.startsWith('SERVER_')) return 'server';
  if (['FILE_NO_SPACE', 'FILE_TOO_LARGE', 'FILE_NAME_TOO_LONG', 'FILE_ACCESS_DENIED', 'FILE_TRANSIENT_ERROR', 'FILE_FAILED'].includes(code)) return 'disk';
  if (code === 'USER_CANCELED' || code === 'USER_SHUTDOWN') return 'user';
  if (['FILE_BLOCKED', 'FILE_VIRUS_INFECTED', 'FILE_SECURITY_CHECK_FAILED'].includes(code)) return 'blocked';
  return 'other';
}

/** A content type as a hint: `type/subtype` only, or ''. */
function cleanMime(mime: unknown): string {
  const m = typeof mime === 'string' ? mime.trim().toLowerCase() : '';
  return /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,99}$/.test(m) ? m : '';
}

/** Chrome's own error code (`NETWORK_FAILED`), or null for anything else. */
function cleanError(error: unknown): string | null {
  return typeof error === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error) ? error : null;
}

function cleanTime(t: unknown): string {
  return typeof t === 'string' && /^[0-9T:.+Z-]{1,40}$/.test(t) ? t : '';
}

function isDangerous(item: Item): boolean {
  const d = (item as { danger?: string }).danger;
  return d !== undefined && d !== 'safe' && d !== 'accepted';
}

// ---------------------------------------------------------------------------
// Attribution.

function observe(details: { url?: string; tabId?: number; requestId?: string; initiator?: string }): void {
  if (typeof details.url !== 'string' || typeof details.tabId !== 'number' || details.tabId < 0) return;
  const now = Date.now();
  observations = observations.filter((o) => now - o.at < OBSERVATION_WINDOW_MS);
  if (observations.length >= MAX_OBSERVATIONS) observations.shift();
  // Chrome writes an opaque origin as the word "null": `pageOrigin` answers null for it.
  const page = typeof details.initiator === 'string' ? pageOrigin(details.initiator) : null;
  const o: Observation = { url: details.url, tabId: details.tabId, requestId: String(details.requestId ?? ''), at: now, session: null, initiator: page ? urlHost(page) : null };
  observations.push(o);
  // The tab's session at the moment the response is seen (#1142): Chrome may
  // close the tab before the download is created.
  void enqueue(async () => {
    o.session = (await sessionOf(o.tabId)) ?? null;
  });
}

interface Attribution {
  session: string;
  rule: AttributionRule;
  allowed?: string[];
  origin: string | null;
  /** The name of a file the extension made itself (#1148). */
  given?: string;
}

/**
 * No rule gave the download to one session. `candidates`: the sessions the
 * evidence pointed at (it was one of them, or a tab nobody owns); null when
 * there was no evidence at all.
 */
interface Unmatched {
  session: null;
  candidates: string[] | null;
}

const unmatchedBy = (owners: Iterable<string | null>): Unmatched => ({ session: null, candidates: [...new Set([...owners].filter((o): o is string => o !== null))].sort() });

/** Rule 2: the response was seen on tabs of exactly one session, and on no other tab. */
async function byRequestTab(item: Item): Promise<Attribution | Unmatched> {
  const now = Date.now();
  const urls = new Set([item.url, item.finalUrl].filter((u): u is string => typeof u === 'string' && u !== ''));
  const seen = observations.filter((o) => !o.used && now - o.at < OBSERVATION_WINDOW_MS && urls.has(o.url));
  if (seen.length === 0) return { session: null, candidates: null };
  for (const o of seen) {
    // The tab was opened by a session's page a moment ago and its owner was still being recorded.
    if (o.session === null) o.session = (await sessionOf(o.tabId)) ?? null;
  }
  const owners = new Set(seen.map((o) => o.session));
  // Responses for this address on tabs of two sessions, or on a tab nobody
  // owns as well: it cannot be told whose download this is.
  const [session] = owners;
  if (owners.size !== 1 || session === null) return unmatchedBy(owners);
  // Timing only picks among one session's own responses: the oldest request
  // is this download's, with every hop of its redirect chain.
  const first = seen[0];
  for (const o of seen) {
    if (o.requestId === first.requestId) o.used = true;
  }
  // The origin the owner reads is the site the file was downloaded from, as a person at the page would say it: the
  // page (or frame) that asked for it. A link that is redirected to a file store on another host (a signed link) is
  // still that page's download. Without a page (an address opened directly): the host of the address asked for,
  // before any redirect.
  return { session, rule: 'request_tab', origin: first.initiator ?? urlHost(item.url || item.finalUrl) };
}

/** A frame of a tab committed a page (`webNavigation.onCommitted`): remember its origin for a while. */
function committed(details: { tabId?: number; url?: string }): void {
  if (typeof details.tabId !== 'number' || details.tabId < 0) return;
  const origin = pageOrigin(details.url);
  if (origin === null) return;
  const now = Date.now();
  for (const [tab, origins] of recent) {
    for (const [o, at] of origins) if (now - at >= OBSERVATION_WINDOW_MS) origins.delete(o);
    if (origins.size === 0) recent.delete(tab);
  }
  const origins = recent.get(details.tabId) ?? new Map<string, number>();
  origins.set(origin, now);
  recent.set(details.tabId, origins);
}

const shownLately = (tabId: number, origin: string): boolean => {
  const at = recent.get(tabId)?.get(origin);
  return at !== undefined && Date.now() - at < OBSERVATION_WINDOW_MS;
};

/**
 * Whether a tab shows `origin`: as its page, in one of its frames, or did so in the last 15 s. A tab whose frames cannot
 * be read may show it (the safe side).
 */
async function tabShows(tab: chrome.tabs.Tab, origin: string): Promise<boolean> {
  if (pageOrigin(tab.url) === origin || pageOrigin(tab.pendingUrl) === origin) return true;
  if (tab.id === undefined) return false;
  if (shownLately(tab.id, origin)) return true;
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    // null: a tab with no document (discarded), which makes no file.
    return (frames ?? []).some((f) => pageOrigin(f.url) === origin);
  } catch {
    return true;
  }
}

/**
 * Rule 3: a script-made download, from a page origin that only tabs of one session show. The page that made it is one of
 * the tabs (or frames) on that origin: when they do not all belong to one session, it cannot be told whose it is. A tab
 * nobody owns counts as somebody else: in the person's own Chrome it may be theirs, in the agent's own it is a page a
 * session that ended left open, whose scripts still run.
 */
async function byPageOrigin(item: Item): Promise<Attribution | Unmatched> {
  const url = item.finalUrl || item.url || '';
  let origin: string | null = null;
  if (/^blob:/i.test(url)) origin = pageOrigin(url);
  else if (/^data:/i.test(url)) origin = pageOrigin(item.referrer);
  if (origin === null) return { session: null, candidates: null };
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return { session: null, candidates: null };
  }
  const owners = new Set<string | null>();
  for (const t of tabs) {
    if (!(await tabShows(t, origin))) continue;
    owners.add(t.id === undefined ? null : ((await sessionOf(t.id)) ?? null));
  }
  const [session] = owners;
  if (owners.size !== 1 || session === null || session === undefined) return owners.size ? unmatchedBy(owners) : { session: null, candidates: null };
  return { session, rule: 'page_origin', origin: urlHost(origin) };
}

async function attribute(item: Item): Promise<Attribution | Unmatched> {
  // Rule 1. `onCreated` arrives before our own `chrome.downloads.download`
  // call has returned the id, and before Chrome has set `byExtensionId` on
  // the item (seen on real Chrome): so the calls in flight are awaited, and
  // the id is looked up among the ids they returned. That match is exact.
  if (starting.size) await Promise.allSettled([...starting]);
  const mine = started.get(item.id);
  if (mine) {
    started.delete(item.id);
    // A file the extension made itself (#1148) has no address to name it or to say where it came from.
    return { session: mine.session, rule: 'agent_started', allowed: mine.allowed, origin: mine.origin !== undefined ? mine.origin : urlHost(item.finalUrl || item.url), given: mine.name };
  }
  // A download an extension started (another one, or ours for no session) is nobody's, and no session's to hear of.
  const by = (item as { byExtensionId?: string }).byExtensionId ?? ((await readItem(item.id)) as { byExtensionId?: string } | undefined)?.byExtensionId;
  if (by) return { session: null, candidates: [] };
  const url = item.finalUrl || item.url || '';
  if (/^(blob|data):/i.test(url)) return byPageOrigin(item);
  return byRequestTab(item);
}

/**
 * The sessions to tell that a download was given to nobody: the ones the evidence pointed at; with no evidence, in the
 * agent's own Chrome (nobody else uses it) every session with a tab, in the person's own Chrome none (it is likely theirs).
 */
async function toTell(u: Unmatched): Promise<string[]> {
  if (u.candidates !== null) return u.candidates;
  if (mode !== 'unattended') return [];
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const t of tabs) {
    const s = t.id === undefined ? undefined : await sessionOf(t.id);
    if (s !== undefined) out.add(s);
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------
// Chrome calls that never throw.

async function cancelItem(id: number): Promise<void> {
  try {
    await api()?.cancel(id);
  } catch {
    // Already finished or gone.
  }
}

async function removeFile(id: number): Promise<boolean> {
  try {
    await api()?.removeFile(id);
    return true;
  } catch {
    // No file (cancelled, already removed by the host agent).
    return false;
  }
}

async function eraseItem(id: number): Promise<void> {
  try {
    await api()?.erase({ id });
  } catch {
    // Already erased.
  }
}

async function readItem(id: number): Promise<Item | undefined> {
  try {
    const found = await api()?.search({ id });
    return found?.[0];
  } catch {
    return undefined;
  }
}

/** Cancel a download in Chrome, remove its file if it had one, and take it out of Chrome's list. Never awaited by the event queue. */
function discard(id: number, cancel: boolean, remove: boolean): void {
  detach(async () => {
    if (cancel) await cancelItem(id);
    if (remove) await removeFile(id);
    await eraseItem(id);
  });
}

/** Stop a session's download for a reason of ours: no file is left, and no entry in Chrome's list. */
function stop(id: number, e: DownloadEntry, why: NonNullable<DownloadEntry['stopped']>, complete = false): void {
  e.stopped = why;
  if (why === 'blocked') {
    e.state = 'interrupted';
    e.reason = 'blocked';
  } else {
    e.state = why;
    delete e.reason;
  }
  e.path = null;
  touch(e);
  discard(id, true, complete);
}

// ---------------------------------------------------------------------------
// Events.

/** Bring an entry up to date with Chrome's item. Returns whether anything changed. */
async function apply(id: number, e: DownloadEntry, item: Item): Promise<boolean> {
  if (e.sessionId === null || e.stopped) return false;
  const before = JSON.stringify(e);
  const total = item.totalBytes > 0 ? item.totalBytes : item.state === 'complete' && item.fileSize > 0 ? item.fileSize : null;
  e.bytesReceived = Math.max(0, item.bytesReceived || 0);
  e.totalBytes = total;
  e.mime = cleanMime(item.mime) || e.mime;
  e.startedAt = cleanTime(item.startTime) || e.startedAt;
  const done = item.state === 'complete';
  const size = Math.max(e.bytesReceived, total ?? 0);
  if (isDangerous(item)) {
    // Never `acceptDanger`: it needs a person, and a file Chrome flags is not the agent's to accept.
    stop(id, e, 'blocked_dangerous', done);
  } else if (e.allowed?.length && !urlAllowed(item.finalUrl || item.url, e.allowed)) {
    // A `download_url` that was redirected off the session's allowed sites.
    stop(id, e, 'blocked', done);
  } else if (maxFileBytes !== undefined && size > maxFileBytes) {
    stop(id, e, 'too_large', done);
  } else if (done) {
    e.state = 'complete';
    e.path = item.filename || null;
    e.error = null;
    delete e.reason;
  } else if (item.state === 'interrupted') {
    e.state = 'interrupted';
    e.error = cleanError(item.error);
    e.reason = interruptReason(item.error);
    e.path = null;
  } else {
    // All bytes may be in while Chrome's native Save dialog is still open
    // ("Ask where to save each file"): the item then has no file name yet.
    const waiting = !item.filename && e.routedAt !== undefined && Date.now() - e.routedAt >= SAVE_DIALOG_AFTER_MS;
    e.state = waiting ? 'awaiting_save_dialog' : 'in_progress';
    delete e.reason;
  }
  if (JSON.stringify(e) === before) return false;
  if (!e.stopped) touch(e);
  return true;
}

async function created(item: Item): Promise<void> {
  await ready();
  if (items.has(item.id)) return;
  const a = await attribute(item);
  if (a.session === null) {
    items.set(item.id, blank(null, null));
    for (const session of await toTell(a)) unmatched.set(session, (unmatched.get(session) ?? 0) + 1);
    if (mode === 'unattended') {
      // Nobody but the agent uses this Chrome: a download no session owns is stopped and forgotten.
      unattributedTotal += 1;
      discard(item.id, true, item.state === 'complete');
    }
    // Attended, or the mode is not known yet: it is the person's. Nothing is done to it.
    await persist();
    return;
  }
  const e = blank(a.session, a.rule);
  e.originDomain = a.origin;
  if (a.allowed?.length) e.allowed = a.allowed;
  if (a.given) e.given = a.given;
  touch(e);
  items.set(item.id, e);
  await apply(item.id, e, item);
  await persist();
  watch();
}

async function fileNameRules(): Promise<FileNameRules | null> {
  if (rules !== undefined) return rules;
  try {
    rules = await loadFileNameRules();
  } catch (e) {
    console.warn('Hexactra: cannot read the file-name rules; downloads are named "file"', e);
    rules = null;
  }
  return rules;
}

/** Chrome's own word for a download that nothing names, with the extension it may add from the content type. */
const CHROME_GENERIC_NAME = /^download(\.[A-Za-z0-9]{1,16})?$/;

/**
 * Whether nothing named this download: no `Content-Disposition`, no
 * `download` attribute and no last segment in the address. Chrome then
 * calls it `download`, with an extension when the content type gives one.
 * Answers that extension ('' for none), or null when the file has a name.
 *
 * A session's file with no name is called by the rule file's default name
 * (`file`), as everywhere else a file has no name.
 *
 * Chrome's word is the English one in a node's own Chrome (it runs in
 * `C.UTF-8`). In a person's Chrome in another language the word is theirs
 * and is kept.
 */
export function unnamedExtension(item: { filename?: string; url?: string; finalUrl?: string }): string | null {
  const base = String(item.filename ?? '').split(/[\\/]/).pop() ?? '';
  const generic = CHROME_GENERIC_NAME.exec(base);
  if (!generic) return null;
  const url = item.finalUrl || item.url || '';
  if (!/^(blob|data):/i.test(url)) {
    let last = '';
    try {
      last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    } catch {
      return null;
    }
    // The address itself says "download": the name is the site's.
    if (/^download(\.|$)/i.test(last)) return null;
  }
  return generic[1] ?? '';
}

async function determine(item: Item, suggest: Suggest): Promise<void> {
  await ready();
  if (!items.has(item.id)) await created(item);
  const e = items.get(item.id);
  if (!e || e.sessionId === null || e.stopped) {
    // Not a session's: Chrome's own choice stands.
    suggest();
    return;
  }
  const r = await fileNameRules();
  const unnamed = unnamedExtension(item);
  const proposed = e.given ?? (unnamed === null ? item.filename : `${r?.defaultName ?? 'file'}${unnamed}`);
  e.name = r ? sanitiseFileName(proposed, r) : fallbackFileName(proposed);
  e.routedAt = Date.now();
  touch(e);
  // One directory per download: two files with one name never collide,
  // from one session or from two. Every part is an id or a sanitised name.
  suggest({ filename: `${ROUTED_DIR}/${e.sessionId}/${item.id}/${e.name}`, conflictAction: 'uniquify' });
  await persist();
}

async function refresh(id: number): Promise<void> {
  const e = items.get(id);
  if (!e || e.sessionId === null || e.stopped) return;
  const item = await readItem(id);
  if (!item) return;
  if (await apply(id, e, item)) await persist();
}

async function changed(delta: { id: number }): Promise<void> {
  await ready();
  await refresh(delta.id);
  watch();
}

async function erased(id: number): Promise<void> {
  await ready();
  const e = items.get(id);
  if (!e) return;
  if (e.sessionId === null) {
    items.delete(id);
  } else if (ACTIVE.has(e.state)) {
    // Removed from Chrome's list while it ran: somebody cancelled it there.
    e.state = 'interrupted';
    e.reason = 'user';
    e.path = null;
    touch(e);
  } else {
    return;
  }
  await persist();
}

/** Re-read every download in progress: bytes received, the cap, a Save dialog. */
export async function refreshActive(): Promise<void> {
  await ready();
  for (const [id, e] of [...items]) {
    if (isActive(e)) await refresh(id);
  }
  watch();
}

function watch(): void {
  const active = [...items.values()].some(isActive);
  if (active && watcher === undefined) {
    watcher = setInterval(() => void enqueue(refreshActive), WATCH_INTERVAL_MS);
  } else if (!active && watcher !== undefined) {
    clearInterval(watcher);
    watcher = undefined;
  }
}

function hideUi(): void {
  if (mode !== 'unattended' || uiHidden) return;
  uiHidden = true;
  try {
    // The download bubble covers the page in screenshots. It is a setting of
    // the whole browser, so it is only changed in the agent's own Chrome.
    const set = (api() as { setUiOptions?: (o: { enabled: boolean }) => Promise<void> } | undefined)?.setUiOptions;
    void Promise.resolve(set?.call(api(), { enabled: false })).catch(() => undefined);
  } catch {
    // Cosmetic.
  }
}

/**
 * What the host agent says about downloads in a request frame: how this
 * Chrome is run and the largest file a session may download. Absent fields
 * change nothing (an older agent sends none: unattributed downloads are then
 * left alone and no cap applies).
 */
export async function setDownloadPolicy(policy: { mode?: unknown; maxFileBytes?: unknown }): Promise<void> {
  await ready();
  const nextMode = policy.mode === 'unattended' || policy.mode === 'attended' ? policy.mode : mode;
  const cap = typeof policy.maxFileBytes === 'number' && Number.isFinite(policy.maxFileBytes) && policy.maxFileBytes > 0 ? Math.floor(policy.maxFileBytes) : maxFileBytes;
  if (nextMode === mode && cap === maxFileBytes) return;
  mode = nextMode;
  maxFileBytes = cap;
  hideUi();
  await persist();
}

/** The policy in force (tests, diagnostics). */
export function downloadPolicy(): { mode: BrowserMode | undefined; maxFileBytes: number | undefined } {
  return { mode, maxFileBytes };
}

// ---------------------------------------------------------------------------
// The registry, as the actions read it.

function view(id: number, e: DownloadEntry): DownloadView {
  const v: DownloadView = {
    download_id: id,
    state: e.state,
    rule: e.rule as AttributionRule,
    name: e.name,
    mime: e.mime,
    bytes_received: e.bytesReceived,
    started_at: e.startedAt,
    changed: e.changed,
  };
  if (e.state === 'interrupted') v.reason = e.reason ?? 'other';
  if (e.totalBytes !== null) v.total_bytes = e.totalBytes;
  if (e.state === 'complete' && e.path) v.path = e.path;
  if (e.error) v.error = e.error;
  if (e.originDomain) v.origin_domain = e.originDomain;
  return v;
}

function needSession(session: string | undefined): string {
  if (session === undefined || readSessionId(session) === undefined) {
    throw new DownloadError('DOWNLOAD_SESSION_REQUIRED', 'a download belongs to a session, and this action named none');
  }
  if (!api()) throw new DownloadError('DOWNLOADS_UNAVAILABLE', 'this browser gives the extension no downloads permission yet');
  return session;
}

/** The session's own download, or `DOWNLOAD_NOT_FOUND` (also for another session's: a caller cannot tell). */
function own(session: string, id: number): DownloadEntry {
  const e = items.get(id);
  if (!e || e.sessionId !== session) throw new DownloadError('DOWNLOAD_NOT_FOUND', 'this session has no such download');
  return e;
}

/** The registry entry of a download, whoever owns it (tests, and the host agent's diagnostics through the service worker). */
export async function downloadEntry(id: number): Promise<DownloadEntry | undefined> {
  await ready();
  await settled();
  const e = items.get(id);
  return e ? { ...e } : undefined;
}

/** `downloads_unattributed_total`: downloads no session owned that were cancelled and erased (unattended mode). */
export async function unattributedCount(): Promise<number> {
  await ready();
  await settled();
  return unattributedTotal;
}

/** `downloads_poll`: the session's downloads, oldest first; never another session's. */
export async function pollDownloads(session: string | undefined, since?: number): Promise<DownloadsPollResult> {
  const s = needSession(session);
  await ready();
  await enqueue(refreshActive);
  // A cursor from before a browser restart is larger than anything here: it filters nothing.
  const after = typeof since === 'number' && since >= 0 && since <= seq ? since : -1;
  const downloads = [...items]
    .filter(([, e]) => e.sessionId === s && e.changed > after)
    .sort(([a], [b]) => a - b)
    .map(([id, e]) => view(id, e));
  return { downloads, cursor: seq, unattributed_total: unattributedTotal, unmatched: unmatched.get(s) ?? 0 };
}

/**
 * Start a download for a session with the profile's cookies (rule 1,
 * `agent_started`). The caller has already checked the session's allowed
 * sites; they are kept with the download, so a redirect off them is stopped.
 * Also the way a page's PDF is saved (#1148, `print-pdf.ts`): `made` then
 * names the file and the site it shows, because a `data:` address does
 * neither.
 */
export async function startDownload(
  session: string | undefined,
  url: string,
  allowed: readonly string[] = [],
  made?: { name: string; origin: string | null },
): Promise<{ download_id: number }> {
  const s = needSession(session);
  await ready();
  const call = (async () => {
    const id = await chrome.downloads.download({ url, saveAs: false, conflictAction: 'uniquify' });
    if (typeof id !== 'number') throw new Error('no id');
    started.set(id, { session: s, allowed: [...allowed], ...(made ? { name: made.name, origin: made.origin } : {}) });
    return id;
  })();
  starting.add(call);
  let id: number;
  try {
    id = await call;
  } catch {
    // Chrome's own words are not passed on: a code is never browser or page text.
    throw new DownloadError('DOWNLOAD_FAILED', 'Chrome did not start the download');
  } finally {
    starting.delete(call);
  }
  await drained();
  return { download_id: id };
}

/**
 * What a native Save dialog of this Chrome could be waiting for (#1148),
 * for the host agent, which answers the dialog (`save_dialog_accept`):
 *
 * - `awaiting`: the session's downloads that have every byte and no file
 *   yet ("Ask where to save each file"). Their dialog points at the routed
 *   path already: the agent presses Enter and types nothing;
 * - `other`: downloads in that shape that are not this session's (the
 *   person's own, another session's). With one of those the agent answers
 *   no dialog: it cannot tell whose it is.
 *
 * With both empty a dialog on screen is a page's own (`showSaveFilePicker`).
 */
export async function saveDialogState(session: string | undefined): Promise<{ awaiting: number[]; other: number }> {
  const s = needSession(session);
  await ready();
  await enqueue(refreshActive);
  let unnamed: Item[] = [];
  try {
    unnamed = ((await chrome.downloads.search({ state: 'in_progress' })) ?? []).filter((item) => !item.filename);
  } catch {
    // No downloads API: nothing of Chrome's waits behind a dialog.
  }
  const awaiting: number[] = [];
  let other = 0;
  for (const item of unnamed) {
    const e = items.get(item.id);
    if (e && e.sessionId === s && !e.stopped && e.routedAt !== undefined) awaiting.push(item.id);
    else other += 1;
  }
  return { awaiting: awaiting.sort((a, b) => a - b), other };
}

/** `download_cancel`: cancel one of the session's downloads. */
export async function cancelDownload(session: string | undefined, id: number): Promise<{ download_id: number; state: DownloadState }> {
  const s = needSession(session);
  await ready();
  await drained();
  own(s, id);
  await enqueue(async () => {
    const e = items.get(id);
    if (e && e.sessionId === s && ACTIVE.has(e.state)) {
      stop(id, e, 'cancelled');
      await persist();
      watch();
    }
  });
  return { download_id: id, state: own(s, id).state };
}

async function drop(id: number, e: DownloadEntry): Promise<boolean> {
  if (ACTIVE.has(e.state)) await cancelItem(id);
  const removed = await removeFile(id);
  await eraseItem(id);
  items.delete(id);
  started.delete(id);
  return removed;
}

/**
 * `download_release`: forget one of the session's downloads. The file is
 * removed if it is still there, and Chrome's history entry is erased (in
 * attended mode this takes it out of the person's download list).
 */
export async function releaseDownload(session: string | undefined, id: number): Promise<{ download_id: number; released: true; file_removed: boolean }> {
  const s = needSession(session);
  await ready();
  await drained();
  const e = own(s, id);
  // Not in the event queue (see `detach`): the queue goes on while Chrome works.
  const removed = await drop(id, e);
  await persist();
  watch();
  return { download_id: id, released: true, file_removed: removed };
}

/**
 * The downloads that began for the session since its previous action, for
 * the response's `downloads_started`. Each is reported once, when it has its
 * name (or has already ended without one).
 */
export async function takeStarted(session: string): Promise<DownloadStarted[]> {
  await ready();
  await drained();
  const out: DownloadStarted[] = [];
  for (const [id, e] of [...items].sort(([a], [b]) => a - b)) {
    if (e.sessionId !== session || e.announced) continue;
    if (e.name === '' && ACTIVE.has(e.state)) continue;
    if (out.length >= MAX_DOWNLOADS_STARTED) break;
    e.announced = true;
    out.push(e.totalBytes !== null ? { download_id: id, name: e.name, total_bytes: e.totalBytes } : { download_id: id, name: e.name });
  }
  if (out.length) await persist();
  return out;
}

/** The agent's `session_closed`: the session's downloads are cancelled, their files removed, and forgotten. */
export async function downloadsSessionClosed(session: string): Promise<void> {
  if (readSessionId(session) === undefined) return;
  await ready();
  await enqueue(async () => {
    let any = false;
    for (const [id, e] of [...items]) {
      if (e.sessionId !== session) continue;
      items.delete(id);
      discard(id, ACTIVE.has(e.state), true);
      any = true;
    }
    for (const [id, s] of [...started]) {
      if (s.session === session) started.delete(id);
    }
    if (unmatched.delete(session)) any = true;
    if (any) await persist();
    watch();
  });
}

/**
 * Register the download listeners. Called synchronously at service worker
 * start (from `startRemoteBridge`), so an event that wakes the worker is
 * delivered. Without the `downloads` permission (a sideloaded extension
 * whose new permission was not accepted yet) nothing is registered.
 */
export function startDownloads(): void {
  if (listening) return;
  listening = true;
  try {
    const d = api();
    if (!d?.onCreated) return;
    // Observational: no blocking, no headers. The request types a download
    // was seen to use (`<a download>` is `other`).
    chrome.webRequest?.onHeadersReceived?.addListener((details) => observe(details), {
      urls: ['<all_urls>'],
      types: ['main_frame', 'sub_frame', 'other'] as chrome.webRequest.ResourceType[],
    });
    // Rule 3 needs the origins a tab's frames showed a moment ago (a page that made a file and left at once).
    chrome.webNavigation?.onCommitted?.addListener((details) => committed(details));
    d.onCreated.addListener((item) => void enqueue(() => created(item)));
    d.onDeterminingFilename.addListener((item, suggest) => {
      // A listener here must always answer, exactly once.
      let answered = false;
      const once: Suggest = (s) => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        try {
          (suggest as Suggest)(s);
        } catch (e) {
          console.warn('Hexactra: Chrome refused the download path', e);
        }
      };
      const timer = setTimeout(() => once(), SUGGEST_TIMEOUT_MS);
      void enqueue(() => determine(item, once)).then(() => once());
      return true;
    });
    d.onChanged.addListener((delta) => void enqueue(() => changed(delta)));
    d.onErased.addListener((id) => void enqueue(() => erased(id)));
    void ready();
  } catch (e) {
    console.warn('Hexactra: cannot watch downloads', e);
  }
}

/** Forget the in-memory state, as a service worker restart does. Storage is untouched. */
export function resetDownloadsForTests(): void {
  items = new Map();
  seq = 0;
  unattributedTotal = 0;
  mode = undefined;
  maxFileBytes = undefined;
  observations = [];
  recent = new Map();
  unmatched = new Map();
  starting = new Set();
  started = new Map();
  loading = null;
  writing = Promise.resolve();
  chain = Promise.resolve();
  detached = new Set();
  listening = false;
  if (watcher !== undefined) clearInterval(watcher);
  watcher = undefined;
  uiHidden = false;
  rules = undefined;
}
