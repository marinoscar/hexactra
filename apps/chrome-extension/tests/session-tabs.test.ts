import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, startRemoteBridge, type BridgeRequest, type RemoteAction } from '../src/remote';
import {
  CLOSED_TAB_GRACE_MS,
  ENDED_SESSION_MEMORY_MS,
  MAX_OWNED_TABS,
  SESSION_TABS_KEY,
  forget,
  own,
  pageOrigin,
  readSessionId,
  release,
  resetSessionTabsForTests,
  sessionClosed,
  sessionOf,
  sessionsWithTabOnOrigin,
  startSessionTabs,
  tabsOf,
} from '../src/session-tabs';

// E57.8 (#1142): the session reaches the extension, and sessions own tabs.

const A = '0b0e7a52-6f0c-4d5e-9c53-1f2a3b4c5d6e';
const B = '7c9d2f10-aaaa-4bbb-8ccc-0123456789ab';

interface Tab {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  status: string;
  openerTabId?: number;
}

type Fn = (...args: never[]) => unknown;

function event<F extends Fn>() {
  const set = new Set<F>();
  return {
    set,
    api: { addListener: (l: F) => set.add(l), removeListener: (l: F) => set.delete(l) },
    fire: (...args: Parameters<F>) => {
      for (const l of set) (l as (...a: Parameters<F>) => unknown)(...args);
    },
  };
}

/** A Chrome with tabs, tab events and a `storage.session` that outlives the service worker. */
function makeChrome(session: Record<string, unknown> | null = {}) {
  const tabs = new Map<number, Tab>([
    [1, { id: 1, windowId: 10, url: 'https://shop.test/cart', title: 'Shop', active: true, status: 'complete' }],
    [2, { id: 2, windowId: 10, url: 'https://bank.test/', title: 'Bank', active: false, status: 'complete' }],
  ]);
  let nextId = 3;
  const created = event<(tab: Tab) => void>();
  const navigationTarget = event<(d: { sourceTabId: number; tabId: number; url: string }) => void>();
  const removed = event<(id: number) => void>();
  const replaced = event<(added: number, removed: number) => void>();
  const updated = event<(id: number, info: { status?: string }, tab: Tab) => void>();
  const sets = vi.fn();
  const api = {
    tabs: {
      get: vi.fn(async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return t;
      }),
      query: vi.fn(async (q: { active?: boolean }) => [...tabs.values()].filter((t) => (q.active ? t.active : true))),
      update: vi.fn(async (id: number, props: { url?: string; active?: boolean }) => {
        const t = tabs.get(id)!;
        if (props.active) {
          for (const o of tabs.values()) o.active = false;
          t.active = true;
        }
        if (props.url) {
          t.url = props.url;
          setTimeout(() => updated.fire(id, { status: 'complete' }, t), 1);
        }
        return t;
      }),
      create: vi.fn(async (props: { url?: string }) => {
        const t: Tab = { id: nextId++, windowId: 10, url: props.url ?? 'about:blank', title: '', active: true, status: 'complete' };
        for (const o of tabs.values()) o.active = false;
        tabs.set(t.id, t);
        created.fire(t); // no openerTabId: the extension opened it
        setTimeout(() => updated.fire(t.id, { status: 'complete' }, t), 1);
        return t;
      }),
      remove: vi.fn(async (id: number) => {
        tabs.delete(id);
        removed.fire(id);
      }),
      onUpdated: updated.api,
      onCreated: created.api,
      onRemoved: removed.api,
      onReplaced: replaced.api,
    },
    scripting: { executeScript: vi.fn(async () => [{ result: { text: 'hello' } }]) },
    windows: { update: vi.fn(async () => undefined) },
    webNavigation: { onCreatedNavigationTarget: navigationTarget.api },
    storage: session
      ? {
          session: {
            get: vi.fn(async (key: string) => (key in session ? { [key]: structuredClone(session[key]) } : {})),
            set: vi.fn(async (items: Record<string, unknown>) => {
              sets();
              Object.assign(session, structuredClone(items));
            }),
          },
        }
      : {},
  };
  /**
   * A page in tab `source` opens a tab (a popup, or a `target=_blank` link).
   * As in real Chrome, the new tab's `openerTabId` is the tab that is active
   * at that moment, which is not always the tab whose page opened it.
   */
  const popup = (source: number, url = 'https://shop.test/receipt.pdf') => {
    const active = [...tabs.values()].find((t) => t.active)?.id;
    const t: Tab = { id: nextId++, windowId: 10, url, title: '', active: true, status: 'loading', openerTabId: active };
    for (const o of tabs.values()) o.active = false;
    tabs.set(t.id, t);
    created.fire(t);
    navigationTarget.fire({ sourceTabId: source, tabId: t.id, url });
    return t.id;
  };
  /** The person opens a tab (Ctrl+T): Chrome names the active tab as its opener. */
  const personOpensTab = () => {
    const active = [...tabs.values()].find((t) => t.active)?.id;
    const t: Tab = { id: nextId++, windowId: 10, url: 'chrome://newtab/', title: '', active: true, status: 'complete', openerTabId: active };
    for (const o of tabs.values()) o.active = false;
    tabs.set(t.id, t);
    created.fire(t);
    return t.id;
  };
  /** The person, or Chrome, closes a tab. */
  const close = (id: number) => {
    tabs.delete(id);
    removed.fire(id);
  };
  return { api, tabs, session, sets, popup, personOpensTab, close, replaced, listeners: { created, removed, replaced, navigationTarget } };
}

let chromeMock: ReturnType<typeof makeChrome>;
let n = 0;

function install(c: ReturnType<typeof makeChrome>) {
  chromeMock = c;
  (globalThis as unknown as { chrome: unknown }).chrome = c.api;
}

/** What a service worker restart does: memory is gone, listeners are registered again, storage stays. */
function restartServiceWorker() {
  for (const e of Object.values(chromeMock.listeners)) e.set.clear();
  resetSessionTabsForTests();
  startSessionTabs();
}

function req(action: RemoteAction, session?: string): BridgeRequest {
  return { type: 'request', id: `r${++n}`, action, deadline_ms: Date.now() + 5_000, ...(session ? { session_id: session } : {}) };
}

/** Let the `void` listeners finish. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  vi.useRealTimers();
  install(makeChrome());
  restartServiceWorker();
});

describe('the session id in the frame', () => {
  it('accepts an opaque token and nothing else', () => {
    expect(readSessionId(A)).toBe(A);
    expect(readSessionId('s_1-x')).toBe('s_1-x');
    for (const bad of [undefined, null, 7, '', 'a/b', '../x', 'a b', 'x'.repeat(129), {}]) {
      expect(readSessionId(bad)).toBeUndefined();
    }
  });
});

describe('ownership from actions', () => {
  it('navigate owns the tab it resolved to, and new_tab the tab it created', async () => {
    const nav = await handleRequest(req({ type: 'navigate', url: 'https://shop.test/orders' }, A));
    expect(nav.ok).toBe(true);
    expect(await sessionOf(1)).toBe(A);
    expect(await tabsOf(A)).toEqual([1]);

    const made = await handleRequest(req({ type: 'new_tab', url: 'https://shop.test/help' }, A));
    expect(made).toMatchObject({ ok: true, result: { tab_id: 3 } });
    expect(await tabsOf(A)).toEqual([1, 3]);
    // The tab nobody acted on has no owner.
    expect(await sessionOf(2)).toBeUndefined();
  });

  it('activate_tab and every other action own the tab they resolved to', async () => {
    expect((await handleRequest(req({ type: 'activate_tab', tab_id: 2 }, A))).ok).toBe(true);
    expect(await tabsOf(A)).toEqual([2]);
    // No tab_id: the active tab of the last focused window, as before.
    expect((await handleRequest(req({ type: 'text' }, A))).ok).toBe(true);
    expect(await tabsOf(A)).toEqual([2]);
    expect((await handleRequest(req({ type: 'text', tab_id: 1 }, A))).ok).toBe(true);
    expect(await tabsOf(A)).toEqual([1, 2]);
  });

  it('an action that names no tab, or a tab that does not exist, owns nothing', async () => {
    expect((await handleRequest(req({ type: 'tabs' }, A))).ok).toBe(true);
    const missing = await handleRequest(req({ type: 'text', tab_id: 99 }, A));
    expect(missing).toMatchObject({ ok: false, error: 'no tab with id 99' });
    expect(await tabsOf(A)).toEqual([]);
    expect(chromeMock.sets).not.toHaveBeenCalled();
  });

  it('does not change which tab an action runs on, or its result', async () => {
    const plain = await handleRequest(req({ type: 'text' }));
    const calls = chromeMock.api.scripting.executeScript.mock.calls.length;
    const owned = await handleRequest(req({ type: 'text' }, A));
    expect({ ...owned, id: '' }).toEqual({ ...plain, id: '' });
    const target = (i: number) => (chromeMock.api.scripting.executeScript.mock.calls[i] as unknown as [{ target: { tabId: number } }])[0].target.tabId;
    expect(target(calls)).toBe(target(0));
  });
});

describe('two sessions on one profile', () => {
  it('each owns its own tabs and neither owns the other\'s', async () => {
    await handleRequest(req({ type: 'navigate', url: 'https://shop.test/a', tab_id: 1 }, A));
    await handleRequest(req({ type: 'navigate', url: 'https://bank.test/b', tab_id: 2 }, B));
    await handleRequest(req({ type: 'new_tab', url: 'https://bank.test/c' }, B));
    expect(await tabsOf(A)).toEqual([1]);
    expect(await tabsOf(B)).toEqual([2, 3]);
    expect(await sessionOf(1)).toBe(A);
    expect(await sessionOf(2)).toBe(B);
    expect(await sessionOf(3)).toBe(B);
  });

  it('a second session acting on an owned tab still runs, and does not take the tab', async () => {
    await handleRequest(req({ type: 'text', tab_id: 1 }, A));
    const r = await handleRequest(req({ type: 'text', tab_id: 1 }, B));
    expect(r).toMatchObject({ ok: true, result: { text: 'hello' } });
    expect(await sessionOf(1)).toBe(A);
    expect(await tabsOf(B)).toEqual([]);
    expect(await own(B, 1)).toBe(A);
  });

  it('tells which sessions have a tab on an origin', async () => {
    await own(A, 1); // shop.test
    await own(B, 2); // bank.test
    expect(await sessionsWithTabOnOrigin('https://shop.test')).toEqual([A]);
    expect(await sessionsWithTabOnOrigin('https://shop.test/any/path?q=1')).toEqual([A]);
    expect(await sessionsWithTabOnOrigin('https://bank.test')).toEqual([B]);
    expect(await sessionsWithTabOnOrigin('https://nobody.test')).toEqual([]);
    expect(await sessionsWithTabOnOrigin('not a url')).toEqual([]);
    // Both sessions now have a tab on the shop: the origin is ambiguous.
    chromeMock.tabs.get(2)!.url = 'https://shop.test/other';
    expect(await sessionsWithTabOnOrigin('https://shop.test')).toEqual([A, B].sort());
    // Another port or scheme is another origin.
    expect(await sessionsWithTabOnOrigin('http://shop.test')).toEqual([]);
    expect(await sessionsWithTabOnOrigin('https://shop.test:8443')).toEqual([]);
    expect(pageOrigin('about:blank')).toBeNull();
  });
});

describe('opener inheritance', () => {
  it('a popup opened from an owned tab belongs to the opener\'s session', async () => {
    await own(A, 1);
    const popup = chromeMock.popup(1);
    await settle();
    expect(await sessionOf(popup)).toBe(A);
    // And a popup of the popup.
    const second = chromeMock.popup(popup);
    await settle();
    expect(await tabsOf(A)).toEqual([1, popup, second]);
  });

  // Seen on real Chrome (tests/e2e/remote-control.e2e.mjs): `openerTabId` is
  // the active tab, so it would hand A's popup to B.
  it('a popup opened by a background tab belongs to that tab\'s session, not to the session whose tab is in front', async () => {
    await own(A, 1);
    await own(B, 2);
    chromeMock.tabs.get(1)!.active = false;
    chromeMock.tabs.get(2)!.active = true;
    const popup = chromeMock.popup(1);
    expect(chromeMock.tabs.get(popup)!.openerTabId).toBe(2);
    await settle();
    expect(await sessionOf(popup)).toBe(A);
    expect(await tabsOf(B)).toEqual([2]);
  });

  it('a tab the person opens while a session\'s tab is in front has no owner', async () => {
    await own(A, 1);
    const mine = chromeMock.personOpensTab();
    expect(chromeMock.tabs.get(mine)!.openerTabId).toBe(1);
    await settle();
    expect(await sessionOf(mine)).toBeUndefined();
    expect(await tabsOf(A)).toEqual([1]);
  });

  it('a tab opened from a tab nobody owns has no owner', async () => {
    await own(A, 1);
    const popup = chromeMock.popup(2);
    await settle();
    expect(await sessionOf(popup)).toBeUndefined();
    expect(await tabsOf(A)).toEqual([1]);
  });

  it('a tab Chrome swaps in keeps the owner', async () => {
    await own(A, 1);
    chromeMock.replaced.fire(41, 1);
    await settle();
    expect(await sessionOf(41)).toBe(A);
    expect(await sessionOf(1)).toBeUndefined();
  });
});

describe('release', () => {
  it('a closed tab leaves the session\'s tabs but keeps its session for the grace period', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    await own(A, 1);
    const popup = chromeMock.popup(1);
    await settle();
    // Chrome closes a target=_blank tab the moment it becomes a download (#1134).
    chromeMock.close(popup);
    await settle();
    expect(await tabsOf(A)).toEqual([1]);
    expect(await sessionOf(popup)).toBe(A);
    vi.setSystemTime(1_000_000 + CLOSED_TAB_GRACE_MS - 1);
    expect(await sessionOf(popup)).toBe(A);
    vi.setSystemTime(1_000_000 + CLOSED_TAB_GRACE_MS);
    expect(await sessionOf(popup)).toBeUndefined();
  });

  it('close_tab releases the tab, and forget drops a closed tab at once', async () => {
    await handleRequest(req({ type: 'text', tab_id: 2 }, A));
    expect((await handleRequest(req({ type: 'close_tab', tab_id: 2 }, A))).ok).toBe(true);
    await settle();
    expect(await tabsOf(A)).toEqual([]);
    expect(await sessionOf(2)).toBe(A);
    await forget(2);
    expect(await sessionOf(2)).toBeUndefined();
  });

  it('a closed tab does not hand its session to a tab opened from it', async () => {
    await own(A, 1);
    await release(1);
    const popup = chromeMock.popup(1);
    await settle();
    expect(await sessionOf(popup)).toBeUndefined();
  });

  it('session_closed drops everything the session owned, and only that', async () => {
    await own(A, 1);
    await own(B, 2);
    const popup = chromeMock.popup(1);
    await settle();
    chromeMock.close(popup);
    await settle();
    await sessionClosed(A);
    expect(await tabsOf(A)).toEqual([]);
    expect(await sessionOf(1)).toBeUndefined();
    expect(await sessionOf(popup)).toBeUndefined();
    expect(await tabsOf(B)).toEqual([2]);
    expect(await sessionsWithTabOnOrigin('https://shop.test')).toEqual([]);
  });

  it('an ended session cannot own again: a late result changes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(5_000_000);
    await own(A, 1);
    await sessionClosed(A);
    expect(await own(A, 1)).toBeUndefined();
    const late = await handleRequest(req({ type: 'new_tab' }, A));
    expect(late.ok).toBe(true);
    expect(await tabsOf(A)).toEqual([]);
    // Another session takes the freed tab.
    expect(await own(B, 1)).toBe(B);
    // The memory of the ended session is bounded in time.
    vi.setSystemTime(5_000_000 + ENDED_SESSION_MEMORY_MS);
    expect(await own(A, 2)).toBe(A);
  });

  it('the agent\'s session_closed frame reaches the map', async () => {
    const onMessage = event<(msg: unknown) => void>();
    const port = { onMessage: onMessage.api, onDisconnect: { addListener: vi.fn() }, postMessage: vi.fn() };
    Object.assign(chromeMock.api, {
      runtime: { connectNative: vi.fn(() => port), getManifest: () => ({ version: 't' }), lastError: undefined },
      action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle: vi.fn() },
    });
    startRemoteBridge();
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'hello', version: 't' });

    onMessage.fire(req({ type: 'navigate', url: 'https://shop.test/x', tab_id: 1 }, A));
    onMessage.fire(req({ type: 'text', tab_id: 2 }, B));
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledTimes(3));
    expect(await tabsOf(A)).toEqual([1]);

    // A malformed frame is ignored; the real one releases the session.
    onMessage.fire({ type: 'session_closed', session_id: '../x' });
    onMessage.fire({ type: 'session_closed' });
    onMessage.fire({ type: 'session_closed', session_id: A });
    await settle();
    expect(await tabsOf(A)).toEqual([]);
    expect(await tabsOf(B)).toEqual([2]);
    // No answer is sent for the frame.
    expect(port.postMessage).toHaveBeenCalledTimes(3);
  });
});

describe('a service worker restart', () => {
  it('restores the map from chrome.storage.session', async () => {
    await handleRequest(req({ type: 'navigate', url: 'https://shop.test/a', tab_id: 1 }, A));
    await handleRequest(req({ type: 'text', tab_id: 2 }, B));
    const popup = chromeMock.popup(1);
    await settle();
    await sessionClosed('gone-session');
    expect(Object.keys((chromeMock.session![SESSION_TABS_KEY] as { tabs: object }).tabs).sort()).toEqual(['1', '2', String(popup)]);

    restartServiceWorker();
    expect(await sessionOf(1)).toBe(A);
    expect(await sessionOf(2)).toBe(B);
    expect(await tabsOf(A)).toEqual([1, popup]);
    // Ownership rules still hold, and so does the memory of ended sessions.
    expect(await own(B, 1)).toBe(A);
    expect(await own('gone-session', 2)).toBeUndefined();
    // Inheritance works for a tab opened after the restart.
    const later = chromeMock.popup(2);
    await settle();
    expect(await sessionOf(later)).toBe(B);
  });

  it('a tab that closed while the worker was asleep is closed, with the grace period from now', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(9_000_000);
    await own(A, 1);
    await own(A, 2);
    chromeMock.tabs.delete(2); // closed; onRemoved was never delivered
    vi.setSystemTime(9_500_000);
    restartServiceWorker();
    expect(await tabsOf(A)).toEqual([1]);
    expect(await sessionOf(2)).toBe(A);
    vi.setSystemTime(9_500_000 + CLOSED_TAB_GRACE_MS);
    expect(await sessionOf(2)).toBeUndefined();
  });

  it('ignores stored entries that are not session tabs', async () => {
    chromeMock.session![SESSION_TABS_KEY] = { tabs: { 1: { s: '../../etc' }, x: { s: A }, 2: { s: B } }, ended: { 'bad id': 1 } };
    restartServiceWorker();
    expect(await sessionOf(1)).toBeUndefined();
    expect(await sessionOf(2)).toBe(B);
  });
});

describe('limits and absence', () => {
  it('keeps at most MAX_OWNED_TABS tabs, dropping closed ones first', async () => {
    await own(A, 1);
    await release(1);
    for (let i = 0; i < MAX_OWNED_TABS; i++) await own(B, 100 + i);
    expect(await sessionOf(1)).toBeUndefined();
    expect((await tabsOf(B)).length).toBe(MAX_OWNED_TABS);
    await own(B, 9_999_999);
    expect((await tabsOf(B)).length).toBe(MAX_OWNED_TABS);
    expect(await sessionOf(100)).toBeUndefined();
  });

  it('works in memory when chrome.storage.session is missing', async () => {
    install(makeChrome(null));
    restartServiceWorker();
    await handleRequest(req({ type: 'text', tab_id: 1 }, A));
    expect(await sessionOf(1)).toBe(A);
  });
});

// Version skew, extension side: an agent from before #1142 sends no
// `session_id`. Everything works as before and nothing is recorded.
describe('an older agent (no session_id)', () => {
  it('actions run as before, no tab gets an owner and nothing is stored', async () => {
    const nav = await handleRequest(req({ type: 'navigate', url: 'https://shop.test/orders' }));
    expect(nav).toMatchObject({ ok: true, result: { tab_id: 1, url: 'https://shop.test/orders' } });
    expect(await handleRequest(req({ type: 'new_tab', url: 'https://shop.test/n' }))).toMatchObject({ ok: true, result: { tab_id: 3 } });
    expect((await handleRequest(req({ type: 'text', tab_id: 2 }))).ok).toBe(true);
    const popup = chromeMock.popup(1);
    chromeMock.close(2);
    await settle();
    for (const id of [1, 2, 3, popup]) expect(await sessionOf(id)).toBeUndefined();
    expect(chromeMock.sets).not.toHaveBeenCalled();
    expect(chromeMock.session).toEqual({});
  });

  it('a session_id that is not a usable id is treated as none', async () => {
    const r = await handleRequest({ ...req({ type: 'text', tab_id: 1 }), session_id: '../../x' });
    expect(r.ok).toBe(true);
    expect(await sessionOf(1)).toBeUndefined();
    expect(chromeMock.sets).not.toHaveBeenCalled();
  });
});
