// The console's live view of a run (E59.9, #1300).
//
// `live_frame` answers with the newest picture of the session's tab. While
// someone asks, the tab runs a CDP screencast (`Page.startScreencast`, the
// recorder's capture path, src/recorder.ts): Chrome sends a frame each time
// the page paints, this module keeps only the newest, and a `live_frame`
// waiting for a newer one gets it at once. A page that does not move sends
// nothing, so after `wait_ms` without a frame one is captured
// (`Page.captureScreenshot`): a still page still gives a frame a second.
// Nobody asking for STOP_AFTER_MS stops the screencast: an unwatched run
// costs nothing.
//
// Not masked, like the live screenshot it replaces (the person watching sees
// the page as it is on the node). The same rule as that screenshot otherwise:
// the control plane refuses a live frame while a secret is asked for or a
// provider's value is on its way, and here no frame is kept or captured while
// a sensitive value is being typed (and for SENSITIVE_MARGIN_MS after), since
// a live frame runs beside the session's other actions rather than in their
// order. Nothing is stored: the newest frame is held in memory and replaced.
//
// When a recording runs on the same tab, its screencast feeds this view too
// (one screencast per tab): this module then neither starts, stops nor
// acknowledges it.

import * as cdp from './cdp.js';
import { recordingOnTab, setScreencastKeeper } from './recorder.js';

export const LIVE_DEFAULT_MAX_WIDTH = 1920;
export const LIVE_DEFAULT_QUALITY = 85;
export const LIVE_DEFAULT_WAIT_MS = 800;
/** Nobody asked for this long: the screencast stops. */
export const STOP_AFTER_MS = 1_200;
/** A screencast quiet for this long while someone asks is started again (a navigation can end it). */
export const LIVE_REARM_AFTER_MS = 2_000;
/** A capture that takes longer is given up (a dialog blocks the page). */
export const LIVE_CAPTURE_TIMEOUT_MS = 400;
/** Frames that arrive this soon after a sensitive typing ended are dropped too. */
export const SENSITIVE_MARGIN_MS = 300;

interface Frame {
  seq: number;
  data: string;
  width: number;
  height: number;
  /** When the frame was captured (ms since the epoch). */
  at: number;
}

interface Live {
  tabId: number;
  maxWidth: number;
  quality: number;
  frame: Frame | null;
  lastAsk: number;
  lastScreencast: number;
  lastRearm: number;
  waiters: Set<() => void>;
}

const lives = new Map<number, Live>();
let seq = 0;
let listening = false;
let reaper: ReturnType<typeof setInterval> | null = null;
let sensitive = 0;
let sensitiveEnded = 0;

/** A sensitive value is being typed: nothing is kept or captured until `end` (and a short margin after). */
export function sensitiveTyping(): () => void {
  sensitive++;
  for (const l of lives.values()) l.frame = null;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    sensitive--;
    sensitiveEnded = Date.now();
  };
}

function withheld(now = Date.now()): boolean {
  return sensitive > 0 || now - sensitiveEnded < SENSITIVE_MARGIN_MS;
}

/** Whether the live view keeps a screencast running on this tab (the recorder then leaves it running). */
export function liveOnTab(tabId: number): boolean {
  return lives.has(tabId);
}
setScreencastKeeper(liveOnTab);

function keep(l: Live, data: string, width: number, height: number, at: number): void {
  if (withheld()) return;
  l.frame = { seq: ++seq, data, width, height, at };
  for (const w of [...l.waiters]) w();
}

function params(l: Live) {
  return { format: 'jpeg', quality: l.quality, maxWidth: l.maxWidth, maxHeight: l.maxWidth, everyNthFrame: 1 };
}

async function arm(l: Live): Promise<void> {
  l.lastRearm = Date.now();
  // A recording's screencast already runs on the tab (with its own settings): use its frames.
  if (recordingOnTab(l.tabId)) return;
  await cdp.send(l.tabId, 'Page.startScreencast', params(l), 5_000).catch(() => undefined);
}

async function stop(l: Live, tabGone = false): Promise<void> {
  if (lives.get(l.tabId) === l) lives.delete(l.tabId);
  for (const w of [...l.waiters]) w();
  // A recording on the tab keeps its screencast; otherwise it ends with the view (whoever started it).
  if (!tabGone && !recordingOnTab(l.tabId)) await cdp.send(l.tabId, 'Page.stopScreencast', undefined, 5_000).catch(() => undefined);
}

function listen(): void {
  if (listening) return;
  listening = true;
  chrome.debugger.onEvent.addListener((source, method, p) => {
    if (method !== 'Page.screencastFrame' || source.tabId === undefined) return;
    const l = lives.get(source.tabId);
    if (!l) return;
    const f = p as { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number; timestamp?: number } };
    // A recording on the tab acknowledges its own frames.
    if (!recordingOnTab(source.tabId)) void chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
    const now = Date.now();
    l.lastScreencast = now;
    const at = typeof f.metadata?.timestamp === 'number' ? Math.min(now, Math.round(f.metadata.timestamp * 1000)) : now;
    keep(l, f.data, Math.round(f.metadata?.deviceWidth ?? 0), Math.round(f.metadata?.deviceHeight ?? 0), at);
  });
  chrome.tabs.onRemoved?.addListener((tabId) => {
    const l = lives.get(tabId);
    if (l) void stop(l, true);
  });
  // A new document: start the screencast again (cheap when it still runs).
  chrome.webNavigation?.onCommitted?.addListener((d) => {
    const l = lives.get(d.tabId);
    if (d.frameId === 0 && l) setTimeout(() => void (lives.get(d.tabId) === l ? arm(l) : undefined), 200);
  });
}

function startReaper(): void {
  if (reaper) return;
  reaper = setInterval(() => {
    const now = Date.now();
    for (const l of [...lives.values()]) if (l.waiters.size === 0 && now - l.lastAsk >= STOP_AFTER_MS) void stop(l);
    if (lives.size === 0 && reaper) {
      clearInterval(reaper);
      reaper = null;
    }
  }, 250);
}

/** A command that may never answer (a dialog): raced, without dropping the debugger session. */
function quick<T>(tabId: number, method: string, p: Record<string, unknown>, ms: number): Promise<T | null> {
  return new Promise((ok) => {
    const timer = setTimeout(() => ok(null), ms);
    Promise.resolve()
      .then(() => chrome.debugger.sendCommand({ tabId }, method, p) as Promise<T>)
      .then(
        (v) => {
          clearTimeout(timer);
          ok(v ?? null);
        },
        () => {
          clearTimeout(timer);
          ok(null);
        },
      );
  });
}

function answer(f: Frame, tabId: number) {
  return { seq: f.seq, mime: 'image/jpeg', data: f.data, width: f.width, height: f.height, captured_at: f.at, tab_id: tabId };
}

export interface LiveFrameOptions {
  after?: number;
  waitMs?: number;
  maxWidth?: number;
  quality?: number;
}

/** The newest frame of `tabId` newer than `after`, waiting up to `waitMs` for one (see the top of this file). */
export async function liveFrame(tabId: number, opts: LiveFrameOptions = {}) {
  if (!cdp.cdpAvailable()) throw new Error('live view unavailable: the debugger API is not available');
  const after = Math.max(0, Math.floor(opts.after ?? 0));
  const waitMs = Math.max(100, Math.min(2_000, opts.waitMs ?? LIVE_DEFAULT_WAIT_MS));
  listen();
  startReaper();
  const now = Date.now();
  let l = lives.get(tabId);
  if (!l) {
    l = {
      tabId, maxWidth: opts.maxWidth ?? LIVE_DEFAULT_MAX_WIDTH, quality: opts.quality ?? LIVE_DEFAULT_QUALITY, frame: null,
      lastAsk: now, lastScreencast: now, lastRearm: 0, waiters: new Set(),
    };
    lives.set(tabId, l);
    await arm(l);
  } else if (now - l.lastScreencast >= LIVE_REARM_AFTER_MS && now - l.lastRearm >= LIVE_REARM_AFTER_MS) {
    void arm(l);
  }
  l.lastAsk = now;
  const live = l;
  if (live.frame && live.frame.seq > after) return answer(live.frame, tabId);
  await new Promise<void>((ok) => {
    const done = () => {
      clearTimeout(timer);
      live.waiters.delete(done);
      ok();
    };
    const timer = setTimeout(done, waitMs);
    live.waiters.add(done);
  });
  live.lastAsk = Date.now();
  if (withheld()) return { seq: after, withheld: true, tab_id: tabId };
  if (live.frame && live.frame.seq > after) return answer(live.frame, tabId);
  // The page did not paint: take a picture of it as it stands.
  const shot = await quick<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: live.quality, fromSurface: true }, LIVE_CAPTURE_TIMEOUT_MS);
  if (shot?.data && !withheld() && lives.get(tabId) === live) {
    keep(live, shot.data, live.frame?.width ?? 0, live.frame?.height ?? 0, Date.now());
    if (live.frame && live.frame.seq > after) return answer(live.frame, tabId);
  }
  // Nothing new to show (a dialog blocks the page): the caller keeps what it has.
  return { seq: after, unchanged: true, tab_id: tabId };
}

/** Forget every live view (tests). */
export function resetLiveView(): void {
  lives.clear();
  if (reaper) clearInterval(reaper);
  reaper = null;
  listening = false;
  sensitive = 0;
  sensitiveEnded = 0;
}
