// Which fabric session owns which tab (E57.8, #1142).
//
// The host agent names the session of every action in its bridge frame
// (`session_id`). This module remembers the tabs each session acted on or
// opened, so a download can later be attributed to exactly one session, or
// to none (#1144, docs/decisions/agent-files.md section 3).
//
// Rules:
// - a tab has at most one owner; a second session acting on an owned tab
//   does not take it;
// - a tab opened from an owned tab (a popup, a `target=_blank` link) belongs
//   to its opener's session. The opener is read from
//   `chrome.webNavigation.onCreatedNavigationTarget`'s `sourceTabId`, the tab
//   whose page opened it. `chrome.tabs.onCreated`'s `openerTabId` is not
//   used: Chrome sets it to the tab that was active when the new tab was
//   added (also for a tab the person opens with Ctrl+T), so a popup opened
//   by a session's background tab would be given to whichever session's tab
//   was in front (seen on real Chrome, tests/e2e/remote-control.e2e.mjs);
// - a closed tab keeps its session for CLOSED_TAB_GRACE_MS: Chrome closes a
//   `target=_blank` tab as soon as it turns into a download, before the
//   download is seen (#1134);
// - `session_closed` from the agent drops everything the session owned;
// - the map lives in `chrome.storage.session`: it survives a service worker
//   restart and is gone with the browser, as tab ids are.
//
// Ownership is used for attribution only. It never decides which tab an
// action runs on, and it authorises nothing. The standalone assistant never
// names a session, so with no bridge this module holds nothing and writes
// nothing.

/** Storage key in `chrome.storage.session`. */
export const SESSION_TABS_KEY = 'hexactra_session_tabs';

/** How long a closed tab still answers `sessionOf` (#1134: 60 s). */
export const CLOSED_TAB_GRACE_MS = 60_000;

/** How long an ended session is remembered, so a late result cannot re-own a tab for it. */
export const ENDED_SESSION_MEMORY_MS = 10 * 60_000;

/** Most tabs remembered; beyond it the oldest closed, then the oldest, go. */
export const MAX_OWNED_TABS = 2_000;
const MAX_ENDED_SESSIONS = 200;

/** A session id as the agent sends it: a short opaque token (a UUID today). */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The frame's `session_id`, or undefined when absent or not a usable id (an older agent sends none). */
export function readSessionId(value: unknown): string | undefined {
  return typeof value === 'string' && SESSION_ID.test(value) ? value : undefined;
}

interface Owned {
  /** The owning session. */
  s: string;
  /** When the tab closed (ms); absent while it is open. */
  closedAt?: number;
}

interface Stored {
  tabs: Record<string, Owned>;
  /** Sessions that ended, by id, with the time (ms). */
  ended: Record<string, number>;
}

let tabs = new Map<number, Owned>();
let ended = new Map<string, number>();
let loading: Promise<void> | null = null;
let writing: Promise<void> = Promise.resolve();
let listening = false;

function area(): chrome.storage.StorageArea | undefined {
  try {
    return chrome.storage?.session;
  } catch {
    return undefined;
  }
}

function prune(now: number) {
  for (const [id, o] of tabs) {
    if (o.closedAt !== undefined && now - o.closedAt >= CLOSED_TAB_GRACE_MS) tabs.delete(id);
  }
  for (const [s, at] of ended) {
    if (now - at >= ENDED_SESSION_MEMORY_MS) ended.delete(s);
  }
  if (tabs.size > MAX_OWNED_TABS) {
    // Closed tabs first (oldest close first), then insertion order.
    const closed = [...tabs].filter(([, o]) => o.closedAt !== undefined).sort((a, b) => a[1].closedAt! - b[1].closedAt!);
    for (const [id] of [...closed, ...tabs]) {
      if (tabs.size <= MAX_OWNED_TABS) break;
      tabs.delete(id);
    }
  }
  while (ended.size > MAX_ENDED_SESSIONS) {
    const first = ended.keys().next().value;
    if (first === undefined) break;
    ended.delete(first);
  }
}

/** Write the map; writes are chained so the last state always wins. */
function persist(): Promise<void> {
  const store = area();
  if (!store) return Promise.resolve();
  writing = writing
    .catch(() => undefined)
    .then(async () => {
      const data: Stored = { tabs: {}, ended: Object.fromEntries(ended) };
      for (const [id, o] of tabs) data.tabs[String(id)] = o;
      try {
        await store.set({ [SESSION_TABS_KEY]: data });
      } catch (e) {
        console.warn('Hexactra: cannot save the session tab map', e);
      }
    });
  return writing;
}

async function load(): Promise<void> {
  const store = area();
  if (!store) return;
  let data: Partial<Stored> | undefined;
  try {
    data = ((await store.get(SESSION_TABS_KEY)) as Record<string, Partial<Stored> | undefined>)?.[SESSION_TABS_KEY];
  } catch (e) {
    console.warn('Hexactra: cannot read the session tab map', e);
    return;
  }
  if (!data || typeof data !== 'object') return;
  const now = Date.now();
  for (const [key, o] of Object.entries(data.tabs ?? {})) {
    const id = Number(key);
    const s = readSessionId(o?.s);
    if (!Number.isInteger(id) || s === undefined || tabs.has(id)) continue;
    tabs.set(id, typeof o.closedAt === 'number' ? { s, closedAt: o.closedAt } : { s });
  }
  for (const [s, at] of Object.entries(data.ended ?? {})) {
    if (readSessionId(s) !== undefined && typeof at === 'number' && !ended.has(s)) ended.set(s, at);
  }
  // A tab that closed while the service worker was asleep and whose
  // `onRemoved` was not delivered: it is closed as of now.
  let changed = false;
  for (const [id, o] of tabs) {
    if (o.closedAt !== undefined) continue;
    try {
      await chrome.tabs.get(id);
    } catch {
      o.closedAt = now;
      changed = true;
    }
  }
  const before = tabs.size + ended.size;
  prune(now);
  if (changed || before !== tabs.size + ended.size) await persist();
}

/** Resolves once the stored map is in memory. Every exported call awaits it. */
export function ready(): Promise<void> {
  loading ??= load();
  return loading;
}

function owner(tabId: number, now: number): string | undefined {
  const o = tabs.get(tabId);
  if (!o) return undefined;
  if (o.closedAt !== undefined && now - o.closedAt >= CLOSED_TAB_GRACE_MS) {
    tabs.delete(tabId);
    return undefined;
  }
  return o.s;
}

/**
 * Record that `sessionId` owns `tabId`. Returns the tab's owner afterwards:
 * `sessionId`, or the session that already owned the tab (it keeps it).
 * Returns undefined, owning nothing, for an ended session or a bad id.
 */
export async function own(sessionId: string, tabId: number | undefined): Promise<string | undefined> {
  if (readSessionId(sessionId) === undefined || typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return undefined;
  await ready();
  const now = Date.now();
  const endedAt = ended.get(sessionId);
  if (endedAt !== undefined && now - endedAt < ENDED_SESSION_MEMORY_MS) return undefined;
  const current = tabs.get(tabId);
  // An open tab keeps its owner. A closed entry is a tab that is gone: a
  // new tab cannot have its id, so this is the same tab's owner still.
  if (current && (current.closedAt === undefined || now - current.closedAt < CLOSED_TAB_GRACE_MS)) return current.s;
  tabs.set(tabId, { s: sessionId });
  prune(now);
  await persist();
  return tabs.get(tabId)?.s;
}

/**
 * The tab closed. Its session is kept for CLOSED_TAB_GRACE_MS, then dropped;
 * `forget` drops it at once.
 */
export async function release(tabId: number): Promise<void> {
  await ready();
  const o = tabs.get(tabId);
  if (!o || o.closedAt !== undefined) return;
  o.closedAt = Date.now();
  prune(o.closedAt);
  await persist();
}

/** Drop a tab's entry now (for #1144, once the downloads seen on a closed tab are settled). */
export async function forget(tabId: number): Promise<void> {
  await ready();
  if (tabs.delete(tabId)) await persist();
}

/** The agent's `session_closed`: the session owns nothing any more, and cannot own again. */
export async function sessionClosed(sessionId: string): Promise<void> {
  if (readSessionId(sessionId) === undefined) return;
  await ready();
  const now = Date.now();
  for (const [id, o] of tabs) {
    if (o.s === sessionId) tabs.delete(id);
  }
  ended.delete(sessionId);
  ended.set(sessionId, now);
  prune(now);
  await persist();
}

/** The session that owns the tab, also for a tab closed less than CLOSED_TAB_GRACE_MS ago. */
export async function sessionOf(tabId: number): Promise<string | undefined> {
  await ready();
  return owner(tabId, Date.now());
}

/** The open tabs the session owns, ascending. */
export async function tabsOf(sessionId: string): Promise<number[]> {
  await ready();
  const out: number[] = [];
  for (const [id, o] of tabs) {
    if (o.s === sessionId && o.closedAt === undefined) out.push(id);
  }
  return out.sort((a, b) => a - b);
}

/** A page's origin as attribution compares it (`https://example.com`); null for a URL with none. */
export function pageOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const o = new URL(url).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

/**
 * The sessions that own an open tab whose page is on `origin` now, sorted.
 * One entry means the origin points at exactly one session; two or more
 * mean a download from that origin belongs to nobody (#1144, rule 3).
 */
export async function sessionsWithTabOnOrigin(origin: string): Promise<string[]> {
  await ready();
  const want = pageOrigin(origin);
  if (want === null) return [];
  const found = new Set<string>();
  for (const [id, o] of [...tabs]) {
    if (o.closedAt !== undefined) continue;
    try {
      const tab = await chrome.tabs.get(id);
      if (pageOrigin(tab.url) === want || pageOrigin(tab.pendingUrl) === want) found.add(o.s);
    } catch {
      // Gone without an onRemoved: nothing to compare.
    }
  }
  return [...found].sort();
}

/** A tab a page opened from an owned tab belongs to that tab's session. */
async function inherit(target: { sourceTabId?: number; tabId?: number }): Promise<void> {
  if (typeof target.tabId !== 'number' || typeof target.sourceTabId !== 'number') return;
  await ready();
  if (tabs.size === 0) return;
  const o = tabs.get(target.sourceTabId);
  // Only an open opener hands its session on.
  if (!o || o.closedAt !== undefined) return;
  await own(o.s, target.tabId);
}

/** Chrome swapped one tab for another (a prerendered page): the owner follows. */
async function replaced(addedTabId: number, removedTabId: number): Promise<void> {
  await ready();
  const o = tabs.get(removedTabId);
  if (!o) return;
  tabs.delete(removedTabId);
  if (!tabs.has(addedTabId)) tabs.set(addedTabId, o);
  await persist();
}

/**
 * Register the tab listeners. Called synchronously at service worker start
 * (from `startRemoteBridge`), so an event that wakes the worker is delivered.
 */
export function startSessionTabs(): void {
  if (listening) return;
  listening = true;
  try {
    chrome.webNavigation?.onCreatedNavigationTarget?.addListener((target) => void inherit(target));
    chrome.tabs.onRemoved?.addListener((tabId) => void release(tabId));
    chrome.tabs.onReplaced?.addListener((added, removed) => void replaced(added, removed));
  } catch (e) {
    console.warn('Hexactra: cannot watch tabs for session ownership', e);
  }
}

/** Forget the in-memory state, as a service worker restart does. Storage is untouched. */
export function resetSessionTabsForTests(): void {
  tabs = new Map();
  ended = new Map();
  loading = null;
  writing = Promise.resolve();
  listening = false;
}
