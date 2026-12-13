// Run recordings (epic #755, docs/decisions/run-recordings.md).
//
// `record_start` runs a CDP screencast of the tab (`Page.startScreencast`,
// through the `debugger` permission) and sends its frames to the offscreen
// document, which encodes them (offscreen-recorder.ts). `record_pull` takes the
// encoded bytes, `record_pause` holds the recording, `record_stop` ends it.
//
// A steady timeline (#1289): Chrome sends a screencast frame only when the
// page paints, and only for a tab in front. The owner's videos jumped 35-56 s
// while a page stood still (a question to the owner), while the run worked
// in a new tab, and after anything that stopped the screencast. So the
// recorder:
// - follows the tab in front of the recorded tab's window (a new tab, a
//   popup) and a tab Chrome replaced (prerender), and re-arms the screencast
//   after a navigation, a detach and whenever it has been quiet for a while
//   (an upload's `Page.disable` stops it);
// - when no frame came for IDLE_MS, captures the tab (`Page.captureScreenshot`)
//   or, when that cannot answer (a dialog, a hidden tab), repeats the last
//   picture, so the video advances at least once a second;
// - acknowledges every frame at once and counts every frame it leaves out;
// - follows a popup window the recorded tab opened (a sign-in or payment
//   popup, #1484): the run acts there, and returns to the opener when it closes;
// - sends the frame the rate limit still holds when it stops or is paused.
//
// THE VIDEO IS NOT MASKED AND WITHHOLDS NOTHING (the owner's decision,
// #882): every frame of the tab is kept, including while a secret, a one-time
// code or a saved value is typed. It exists only when the owner opted the run
// in. Frames are left out only while the recording is paused (the run is
// paused by its owner) and by the rate limit below.

import * as cdp from './cdp.js';
import { RECORDING_MIME } from './recording-format.js';
import { OFFSCREEN_TARGET } from './offscreen-recorder.js';

/** Most bytes of `data` one pull returns. */
export const MAX_PULL_BYTES = 8 * 1024 * 1024;
/** At most this many frames a second are encoded; the latest of a burst is kept. */
export const MAX_FPS = 15;
/** Frames are at most this wide: the tab's real size up to 1920 px (the owner's decision, #1289: videos are for debugging). */
export const DEFAULT_MAX_WIDTH = 1920;
export const DEFAULT_QUALITY = 92;
/** With no new frame for this long, the recorder captures or repeats one: the video never stands still longer. */
export const IDLE_MS = 700;
/** How often the watchdog looks. */
export const WATCH_EVERY_MS = 250;
/** With no screencast frame for this long, the screencast is started again (it may have been stopped under us). */
export const REARM_AFTER_MS = 2_000;
/** A capture that takes longer is abandoned for this second (a dialog blocks the page): the last picture is repeated instead. */
export const CAPTURE_TIMEOUT_MS = 400;
/** After a capture that did not answer, the last picture is repeated without asking again for this long. */
export const CAPTURE_BACKOFF_MS = 5_000;
const OFFSCREEN_URL = 'offscreen-recorder.html';

/** Raised for a recording action that cannot be performed. */
export class RecordingError extends Error {}

interface Recording {
  id: string;
  tabId: number;
  windowId: number | null;
  maxWidth: number;
  quality: number;
  startedAt: number;
  paused: boolean;
  seq: number;
  dropped: number;
  lastSent: number;
  pending: { data: string; at: number } | null;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  ended: string | null;
  /** When the last screencast frame came (ms). */
  lastScreencast: number;
  lastRearm: number;
  /** The last picture sent to the encoder (to tell a captured picture that did not change). */
  lastData: string | null;
  capturing: boolean;
  watch: ReturnType<typeof setInterval> | null;
  repeated: number;
  captured: number;
  captureFailed: number;
  lastCaptureFailed: number;
  rearmed: number;
  /** Longest time between two frames sent to the encoder (ms). */
  longestGap: number;
}

const recordings = new Map<string, Recording>();
let listening = false;
/** Whether another user of the tab's screencast (the live view, #1300) still needs it: then the recorder never stops it. */
let keepScreencast: (tabId: number) => boolean = () => false;

export function setScreencastKeeper(fn: (tabId: number) => boolean): void {
  keepScreencast = fn;
}

/** Whether a recording runs on this tab (its screencast then feeds the live view too). */
export function recordingOnTab(tabId: number): boolean {
  for (const r of recordings.values()) if (r.tabId === tabId && !r.ended) return true;
  return false;
}

function stopScreencast(tabId: number): Promise<unknown> {
  if (keepScreencast(tabId)) return Promise.resolve();
  return cdp.send(tabId, 'Page.stopScreencast', undefined, 5_000).catch(() => undefined);
}

function suppressed(r: Recording): boolean {
  return r.paused;
}

async function offscreen<T>(msg: Record<string, unknown>): Promise<T> {
  const reply = (await chrome.runtime.sendMessage({ target: OFFSCREEN_TARGET, ...msg })) as { ok: boolean; result?: T; error?: string } | undefined;
  if (!reply) throw new RecordingError('encoder_unavailable: the offscreen recorder did not answer');
  if (!reply.ok) throw new RecordingError(reply.error ?? 'encoder_failed');
  return reply.result as T;
}

async function ensureOffscreen(): Promise<void> {
  const api = (chrome as unknown as { offscreen?: { hasDocument?: () => Promise<boolean>; createDocument: (o: unknown) => Promise<void> } }).offscreen;
  if (!api) throw new RecordingError('encoder_unavailable: this Chrome has no offscreen documents');
  if (api.hasDocument && (await api.hasDocument())) return;
  try {
    await api.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['BLOBS'],
      justification: 'Encode the screencast of a run the owner chose to record into a video.',
    });
  } catch (e) {
    if (!/single offscreen|already/i.test(e instanceof Error ? e.message : String(e))) {
      throw new RecordingError(`encoder_unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function sent(r: Recording, at: number): void {
  if (r.lastSent) r.longestGap = Math.max(r.longestGap, at - r.lastSent);
  r.lastSent = at;
}

function send(r: Recording, data: string, at: number): void {
  sent(r, at);
  r.lastData = data;
  void offscreen({ cmd: 'frame', id: r.id, data, ts: at - r.startedAt }).catch(() => {
    r.dropped++;
  });
}

/** The last picture again at `at`: the page did not change, or cannot be seen now. */
function repeat(r: Recording, at: number): void {
  if (!r.lastData) return;
  sent(r, at);
  r.repeated++;
  void offscreen({ cmd: 'repeat', id: r.id, ts: at - r.startedAt }).catch(() => {
    r.dropped++;
  });
}

function screencastParams(r: Recording) {
  return { format: 'jpeg', quality: r.quality, maxWidth: r.maxWidth, maxHeight: r.maxWidth, everyNthFrame: 1 };
}

/** Start the screencast again on the recorded tab (after a navigation, a detach, a new tab in front, or a quiet spell). Never throws. */
async function rearm(r: Recording): Promise<void> {
  if (r.ended) return;
  r.lastRearm = Date.now();
  r.rearmed++;
  await cdp.send(r.tabId, 'Page.startScreencast', screencastParams(r), 5_000).catch(() => undefined);
}

/** A command on the recorded tab that may never answer (a dialog): raced, without dropping the debugger session as cdp.send would. */
function quick<T>(tabId: number, method: string, params: Record<string, unknown>, ms: number): Promise<T | null> {
  return new Promise((ok) => {
    const timer = setTimeout(() => ok(null), ms);
    Promise.resolve()
      .then(() => chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>)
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

/** Once a quarter second: keep the video moving and the screencast alive. */
async function watch(r: Recording): Promise<void> {
  if (r.ended || suppressed(r) || r.capturing) return;
  const now = Date.now();
  if (now - r.lastScreencast >= REARM_AFTER_MS && now - r.lastRearm >= REARM_AFTER_MS) void rearm(r);
  if (now - r.lastSent < IDLE_MS || r.pending) return;
  if (now - r.lastCaptureFailed < CAPTURE_BACKOFF_MS) {
    repeat(r, now);
    return;
  }
  r.capturing = true;
  try {
    const shot = await quick<{ data: string }>(r.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: r.quality, fromSurface: true }, CAPTURE_TIMEOUT_MS);
    if (!shot) {
      r.captureFailed++;
      r.lastCaptureFailed = Date.now();
    }
    if (r.ended || suppressed(r)) return;
    const at = Date.now();
    // A frame may have come while the capture ran.
    if (at - r.lastSent < IDLE_MS / 2) return;
    if (shot?.data && shot.data !== r.lastData) {
      r.captured++;
      send(r, shot.data, at);
    } else {
      repeat(r, at);
    }
  } finally {
    r.capturing = false;
  }
}

/** Record `tabId` from now on instead of the tab recorded so far. */
function follow(r: Recording, tabId: number): void {
  if (r.ended || r.tabId === tabId) return;
  const old = r.tabId;
  void stopScreencast(old);
  r.tabId = tabId;
  r.lastScreencast = 0;
  void rearm(r);
}

/** Send the frame the rate limit still holds (#1484): it is the newest picture, and a stop or a pause must not lose it. */
function flush(r: Recording): void {
  if (r.pendingTimer) clearTimeout(r.pendingTimer);
  r.pendingTimer = null;
  const p = r.pending;
  r.pending = null;
  if (p && !r.ended && !suppressed(r)) send(r, p.data, Math.max(p.at, r.lastSent + 1));
}

/** Decide about one screencast frame: drop it, keep it, or hold it for the rate limit. */
function onFrame(r: Recording, data: string): void {
  if (r.ended) return;
  if (suppressed(r)) {
    r.dropped++;
    return;
  }
  const at = Date.now();
  r.lastScreencast = at;
  {
    const gap = 1000 / MAX_FPS;
    if (at - r.lastSent >= gap) {
      send(r, data, at);
      return;
    }
    // Too soon: keep the latest frame of the burst and send it when its slot comes.
    if (r.pending) r.dropped++;
    r.pending = { data, at };
    if (!r.pendingTimer) {
      r.pendingTimer = setTimeout(() => {
        r.pendingTimer = null;
        const p = r.pending;
        r.pending = null;
        if (p && !r.ended && !suppressed(r)) send(r, p.data, Math.max(p.at, r.lastSent + gap));
      }, Math.max(0, r.lastSent + gap - at));
    }
  }
}

function listen(): void {
  if (listening) return;
  listening = true;
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method !== 'Page.screencastFrame' || source.tabId === undefined) return;
    const p = params as { data: string; sessionId: number };
    // Always acknowledge, or Chrome stops sending frames.
    void chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined);
    for (const r of recordings.values()) if (r.tabId === source.tabId) onFrame(r, p.data);
  });
  // A detach the person made (the "cancel" of the debugging bar) ends the recording; any other (a command that timed out, E54.7) is
  // re-attached by the next re-arm.
  chrome.debugger.onDetach?.addListener((source, reason) => {
    for (const r of recordings.values()) {
      if (r.tabId !== source.tabId || r.ended) continue;
      if (reason === 'canceled_by_user') r.ended = 'detached';
      else r.lastRearm = 0;
    }
  });
  chrome.tabs.onRemoved?.addListener((tabId) => {
    for (const r of recordings.values()) {
      if (r.tabId !== tabId || r.ended) continue;
      // The run goes on in the window's next tab: record it; with none left, the recording ends.
      const windowId = r.windowId;
      void (windowId === null ? Promise.resolve([]) : chrome.tabs.query({ active: true, windowId }).catch(() => []))
        .then((next) => {
          const id = next.find((t) => t.id !== undefined && t.id !== tabId)?.id;
          if (id === undefined) r.ended = r.ended ?? 'tab_closed';
          else follow(r, id);
        });
    }
  });
  // A new tab in front of the recorded one (a popup, a link opened in a new tab, the agent's switch): the run acts on the tab in front.
  chrome.tabs.onActivated?.addListener(({ tabId, windowId }) => {
    for (const r of recordings.values()) if (r.windowId === windowId) follow(r, tabId);
  });
  // A popup WINDOW the recorded tab opened (a sign-in or payment popup, #1484): the run acts there, so the video shows it. Only a tab
  // the recorded tab opened is followed into another window; when it closes, `onRemoved` returns to the recorded window's tab.
  chrome.tabs.onCreated?.addListener((tab) => {
    if (tab.id === undefined || tab.openerTabId === undefined) return;
    for (const r of recordings.values()) {
      if (!r.ended && r.tabId === tab.openerTabId && r.windowId !== null && tab.windowId !== r.windowId) follow(r, tab.id);
    }
  });
  chrome.tabs.onReplaced?.addListener((added, removed) => {
    for (const r of recordings.values()) if (r.tabId === removed) follow(r, added);
  });
  // A new document: start the screencast again (cheap when it still runs).
  chrome.webNavigation?.onCommitted?.addListener((d) => {
    if (d.frameId !== 0) return;
    for (const r of recordings.values()) if (r.tabId === d.tabId && !r.ended) setTimeout(() => void rearm(r), 200);
  });
}

function get(id: string): Recording {
  const r = recordings.get(id);
  if (!r) throw new RecordingError(`recording_not_found: no recording ${id}`);
  return r;
}

function newId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return 'rec-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function recordStart(tabId: number, maxWidth = DEFAULT_MAX_WIDTH, quality = DEFAULT_QUALITY) {
  for (const r of recordings.values()) {
    if (r.tabId === tabId && !r.ended) throw new RecordingError(`recording_active: this tab is already recorded (${r.id})`);
  }
  if (!cdp.cdpAvailable()) throw new RecordingError('encoder_unavailable: the debugger API is not available');
  await ensureOffscreen();
  const id = newId();
  await offscreen({ cmd: 'open', id });
  const windowId = await Promise.resolve()
    .then(() => chrome.tabs.get(tabId))
    .then((t) => t?.windowId ?? null, () => null);
  const r: Recording = {
    id, tabId, windowId, maxWidth, quality, startedAt: Date.now(), paused: false, seq: 0, dropped: 0, lastSent: 0,
    pending: null, pendingTimer: null, ended: null, lastScreencast: Date.now(), lastRearm: Date.now(), lastData: null, capturing: false,
    watch: null, repeated: 0, captured: 0, captureFailed: 0, lastCaptureFailed: 0, rearmed: 0, longestGap: 0,
  };
  recordings.set(id, r);
  listen();
  try {
    // One screencast per tab: the live view (#1300) may run one already, when the owner watched the run from its start (#1359). Chrome then
    // refuses a second ("Screencast is already active"): stop it and start the recording's own; the live view takes its frames from it.
    if (keepScreencast(tabId)) await cdp.send(tabId, 'Page.stopScreencast', undefined, 5_000).catch(() => undefined);
    await cdp.send(tabId, 'Page.startScreencast', screencastParams(r)).catch(async (e: unknown) => {
      if (!/already active/i.test(e instanceof Error ? e.message : String(e))) throw e;
      await cdp.send(tabId, 'Page.stopScreencast', undefined, 5_000).catch(() => undefined);
      await cdp.send(tabId, 'Page.startScreencast', screencastParams(r));
    });
  } catch (e) {
    recordings.delete(id);
    await offscreen({ cmd: 'close', id, ts: 0 }).catch(() => undefined);
    throw new RecordingError(`cannot record this tab: ${e instanceof Error ? e.message : String(e)}`);
  }
  r.watch = setInterval(() => void watch(r), WATCH_EVERY_MS);
  return { recording_id: id, tab_id: tabId };
}

type Taken = { data: string; size: number; error: string | null; frames: number; dropped: number; bytes_total: number; duration_ms: number };

function chunk(r: Recording, t: Taken, done: boolean) {
  return {
    mime: RECORDING_MIME,
    data: t.data,
    seq: r.seq++,
    frames: t.frames,
    dropped: t.dropped + r.dropped,
    bytes_total: t.bytes_total,
    duration_ms: t.duration_ms,
    frames_repeated: r.repeated,
    frames_captured: r.captured,
    captures_failed: r.captureFailed,
    rearmed: r.rearmed,
    longest_gap_ms: r.longestGap,
    ...(r.ended ? { ended: r.ended } : {}),
    ...(t.error ? { encoder_error: t.error } : {}),
    ...(done ? { done: true } : {}),
  };
}

export async function recordPull(id: string) {
  const r = get(id);
  return chunk(r, await offscreen<Taken>({ cmd: 'take', id, max: MAX_PULL_BYTES }), false);
}

export function recordPause(id: string, paused: boolean) {
  const r = get(id);
  // The picture from before the pause is kept; nothing after it is.
  if (paused) flush(r);
  r.paused = paused;
  return { paused };
}

export async function recordStop(id: string) {
  const r = get(id);
  flush(r);
  if (!r.ended) r.ended = 'stopped';
  if (r.watch) clearInterval(r.watch);
  if (r.pendingTimer) clearTimeout(r.pendingTimer);
  await stopScreencast(r.tabId);
  const t = await offscreen<Taken>({ cmd: 'close', id, ts: Date.now() - r.startedAt });
  recordings.delete(id);
  return chunk(r, t, true);
}

/** Forget every recording (tests). */
export function resetRecorder(): void {
  for (const r of recordings.values()) if (r.watch) clearInterval(r.watch);
  recordings.clear();
  listening = false;
}
