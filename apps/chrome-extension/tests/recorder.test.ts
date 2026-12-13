import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { IDLE_MS, MAX_FPS, REARM_AFTER_MS, recordPause, recordPull, recordStart, recordStop, resetRecorder } from '../src/recorder';
import { RECORDING_MIME, RecordQueue, encodeFrame, encodeHeader, toBase64 } from '../src/recording-format';
import { handleRequest } from '../src/remote';

type EventListener = (source: { tabId?: number }, method: string, params: unknown) => void;

function makeChrome(opts: { offscreen?: boolean; focusSensitive?: () => boolean; capture?: () => unknown } = {}) {
  const events: EventListener[] = [];
  const commands: { method: string; params?: unknown }[] = [];
  const received: { id: string; data: string; ts: number }[] = [];
  const repeats: number[] = [];
  const open = new Set<string>();
  const on = {
    activated: [] as ((i: { tabId: number; windowId: number }) => void)[],
    detach: [] as ((s: { tabId?: number }, r: string) => void)[],
    created: [] as ((t: { id?: number; windowId: number; openerTabId?: number }) => void)[],
    removed: [] as ((tabId: number) => void)[],
  };
  const api = {
    debugger: {
      attach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async (_t: unknown, method: string, params?: unknown) => {
        commands.push({ method, params });
        if (method === 'Runtime.evaluate') return { result: { type: 'boolean', value: opts.focusSensitive?.() ?? false } };
        if (method === 'Page.captureScreenshot') return opts.capture ? opts.capture() : {};
        return {};
      }),
      onEvent: { addListener: (l: EventListener) => events.push(l) },
      onDetach: { addListener: (l: (typeof on.detach)[number]) => on.detach.push(l) },
    },
    tabs: {
      get: vi.fn(async (id: number) => ({ id, windowId: 1, url: 'https://shop.test/', active: true, status: 'complete' })),
      query: vi.fn(async () => [{ id: 1, windowId: 1, url: 'https://shop.test/', active: true, status: 'complete' }]),
      onRemoved: { addListener: (l: (typeof on.removed)[number]) => on.removed.push(l) },
      onCreated: { addListener: (l: (typeof on.created)[number]) => on.created.push(l) },
      onActivated: { addListener: (l: (typeof on.activated)[number]) => on.activated.push(l) },
    },
    runtime: {
      sendMessage: vi.fn(async (msg: { cmd: string; id: string; data?: string; ts?: number }) => {
        // A fake offscreen encoder: one "encoded" record per frame.
        if (msg.cmd === 'open') {
          open.add(msg.id);
          return { ok: true, result: {} };
        }
        if (!open.has(msg.id)) return { ok: false, error: 'recording_not_found' };
        if (msg.cmd === 'frame') {
          received.push({ id: msg.id, data: msg.data!, ts: msg.ts! });
          return { ok: true, result: {} };
        }
        if (msg.cmd === 'repeat') {
          repeats.push(msg.ts!);
          return { ok: true, result: {} };
        }
        const taken = { data: toBase64(new Uint8Array(received.length)), size: received.length, error: null, frames: received.length, dropped: 0, bytes_total: received.length, duration_ms: 1000 };
        if (msg.cmd === 'close') open.delete(msg.id);
        return { ok: true, result: taken };
      }),
    },
    ...(opts.offscreen === false
      ? {}
      : { offscreen: { hasDocument: vi.fn(async () => false), createDocument: vi.fn(async () => undefined) } }),
  };
  const frame = (tabId: number, data: string) => {
    for (const l of events) l({ tabId }, 'Page.screencastFrame', { data, sessionId: 7 });
  };
  return { api, commands, received, repeats, frame, on };
}

let c: ReturnType<typeof makeChrome>;
const gap = 1000 / MAX_FPS + 5;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  resetCdp();
  resetRecorder();
  c = makeChrome();
  vi.stubGlobal('chrome', c.api);
});

afterEach(() => {
  vi.useRealTimers();
});

async function tick(ms = gap) {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('run recordings (#755)', () => {
  it('starts a screencast, keeps frames in order, acknowledges each, and pulls chunks', async () => {
    const { recording_id } = await recordStart(1);
    expect(recording_id).toMatch(/^rec-[0-9a-f]{24}$/);
    expect(c.commands.find((x) => x.method === 'Page.startScreencast')?.params).toMatchObject({ format: 'jpeg', maxWidth: 1920, quality: 92 });
    c.frame(1, 'A');
    await tick();
    c.frame(1, 'B');
    await tick();
    expect(c.received.map((r) => r.data)).toEqual(['A', 'B']);
    expect(c.commands.filter((x) => x.method === 'Page.screencastFrameAck')).toHaveLength(2);
    const first = await recordPull(recording_id);
    expect(first).toMatchObject({ mime: RECORDING_MIME, seq: 0, frames: 2 });
    expect((await recordPull(recording_id)).seq).toBe(1);
  });

  it('keeps the latest frame of a burst and drops the rest', async () => {
    const { recording_id } = await recordStart(1);
    c.frame(1, 'A');
    await vi.advanceTimersByTimeAsync(1);
    c.frame(1, 'B');
    await vi.advanceTimersByTimeAsync(1);
    c.frame(1, 'C');
    await tick(200);
    expect(c.received.map((r) => r.data)).toEqual(['A', 'C']);
    expect((await recordPull(recording_id)).dropped).toBe(1);
  });

  it('keeps every frame while a sensitive value is typed: the recording withholds nothing (#882)', async () => {
    await recordStart(1);
    const typing = handleRequest({ type: 'request', id: 't', action: { type: 'type_keys', text: '424242', sensitive: true }, deadline_ms: Date.now() + 10_000 });
    c.frame(1, 'while-typing');
    await tick();
    await typing;
    c.frame(1, 'right-after');
    await tick();
    expect(c.received.map((r) => r.data)).toEqual(['while-typing', 'right-after']);
  });

  it('keeps every frame while a password field has focus, and never asks the page (#882)', async () => {
    c = makeChrome({ focusSensitive: () => true });
    vi.stubGlobal('chrome', c.api);
    await recordStart(1);
    c.frame(1, 'password-field');
    await tick();
    expect(c.received.map((r) => r.data)).toEqual(['password-field']);
    expect(c.commands.some((x) => x.method === 'Runtime.evaluate')).toBe(false);
  });

  it('keeps no frame while paused', async () => {
    const { recording_id } = await recordStart(1);
    expect(recordPause(recording_id, true)).toEqual({ paused: true });
    c.frame(1, 'while-paused');
    await tick();
    recordPause(recording_id, false);
    c.frame(1, 'resumed');
    await tick();
    expect(c.received.map((r) => r.data)).toEqual(['resumed']);
  });

  it('stops: ends the screencast, returns the last bytes with done, and forgets the recording', async () => {
    const { recording_id } = await recordStart(1);
    const last = await recordStop(recording_id);
    expect(last).toMatchObject({ mime: RECORDING_MIME, done: true, ended: 'stopped' });
    expect(c.commands.some((x) => x.method === 'Page.stopScreencast')).toBe(true);
    await expect(recordPull(recording_id)).rejects.toThrow(/recording_not_found/);
  });

  it('a page that stands still: a capture, else the last picture again, at least once a second, and the screencast re-armed (#1289)', async () => {
    const { recording_id } = await recordStart(1);
    c.frame(1, 'A');
    await tick();
    await tick(3_000);
    // The fake capture answers no picture: the last one is repeated.
    expect(c.received.map((r) => r.data)).toEqual(['A']);
    expect(c.repeats.length).toBeGreaterThanOrEqual(3);
    const times = [c.received[0]!.ts, ...c.repeats];
    expect(Math.max(...times.slice(1).map((t, i) => t - times[i]!))).toBeLessThanOrEqual(IDLE_MS + 300);
    expect(c.commands.filter((x) => x.method === 'Page.startScreencast').length).toBeGreaterThanOrEqual(2);
    const stats = await recordPull(recording_id);
    expect(stats).toMatchObject({ frames_repeated: c.repeats.length });
    expect(stats.longest_gap_ms).toBeLessThanOrEqual(IDLE_MS + 300);
  });

  it('a capture that shows a change is kept as a frame; an unchanged one is a repeat', async () => {
    c = makeChrome({ capture: () => ({ data: 'B' }) });
    vi.stubGlobal('chrome', c.api);
    await recordStart(1);
    c.frame(1, 'A');
    await tick();
    await tick(2_000);
    expect(c.received.map((r) => r.data)).toEqual(['A', 'B']);
    expect(c.repeats.length).toBeGreaterThanOrEqual(1);
  });

  it('follows a new tab in front of the recorded one, and keeps recording after a detach it did not ask for', async () => {
    await recordStart(1);
    c.frame(1, 'A');
    await tick();
    for (const l of c.on.activated) l({ tabId: 2, windowId: 1 });
    await tick();
    expect(c.commands.some((x) => x.method === 'Page.stopScreencast')).toBe(true);
    c.frame(1, 'old tab');
    c.frame(2, 'new tab');
    await tick();
    expect(c.received.map((r) => r.data)).toEqual(['A', 'new tab']);
    for (const l of c.on.detach) l({ tabId: 2 }, 'target_closed');
    const before = c.commands.filter((x) => x.method === 'Page.startScreencast').length;
    await tick(REARM_AFTER_MS + 500);
    expect(c.commands.filter((x) => x.method === 'Page.startScreencast').length).toBeGreaterThan(before);
    c.frame(2, 'still recording');
    await tick();
    expect(c.received.at(-1)?.data).toBe('still recording');
  });

  it('follows a popup window the recorded tab opened, returns to the opener when it closes, and ignores other windows (#1484)', async () => {
    await recordStart(1);
    c.frame(1, 'opener');
    await tick();
    // A window the recorded tab did not open (the person's own, another run's) is never followed.
    for (const l of c.on.created) l({ id: 8, windowId: 3 });
    for (const l of c.on.created) l({ id: 9, windowId: 4, openerTabId: 77 });
    for (const l of c.on.activated) l({ tabId: 8, windowId: 3 });
    c.frame(8, 'not ours');
    await tick();
    for (const l of c.on.created) l({ id: 5, windowId: 2, openerTabId: 1 });
    await tick();
    c.frame(1, 'opener behind the popup');
    c.frame(5, 'popup');
    await tick();
    for (const l of c.on.removed) l(5);
    await tick();
    c.frame(1, 'opener again');
    await tick();
    expect(c.received.map((r) => r.data)).toEqual(['opener', 'popup', 'opener again']);
  });

  it('keeps the frame the rate limit still holds at stop and at pause (#1484)', async () => {
    const a = await recordStart(1);
    c.frame(1, 'A');
    c.frame(1, 'last before pause');
    recordPause(a.recording_id, true);
    c.frame(1, 'while paused');
    await tick();
    recordPause(a.recording_id, false);
    c.frame(1, 'B');
    await tick();
    c.frame(1, 'C');
    c.frame(1, 'last before stop');
    await recordStop(a.recording_id);
    expect(c.received.map((r) => r.data)).toEqual(['A', 'last before pause', 'B', 'C', 'last before stop']);
    const ts = c.received.map((r) => r.ts);
    expect([...ts].sort((x, y) => x - y)).toEqual(ts);
    expect(new Set(ts).size).toBe(ts.length);
  });

  it('a detach the person made ends the recording', async () => {
    const { recording_id } = await recordStart(1);
    for (const l of c.on.detach) l({ tabId: 1 }, 'canceled_by_user');
    expect(await recordPull(recording_id)).toMatchObject({ ended: 'detached' });
  });

  it('refuses a second recording of the same tab', async () => {
    await recordStart(1);
    await expect(recordStart(1)).rejects.toThrow(/recording_active/);
  });

  it('fails clearly when Chrome has no offscreen documents', async () => {
    c = makeChrome({ offscreen: false });
    vi.stubGlobal('chrome', c.api);
    await expect(recordStart(1)).rejects.toThrow(/encoder_unavailable/);
  });

  it('is reachable through the bridge, with typed errors', async () => {
    const started = await handleRequest({ type: 'request', id: '1', action: { type: 'record_start' }, deadline_ms: Date.now() + 10_000 });
    expect(started.ok).toBe(true);
    const missing = await handleRequest({ type: 'request', id: '2', action: { type: 'record_pull', recording_id: 'rec-none' }, deadline_ms: Date.now() + 10_000 });
    expect(missing).toMatchObject({ ok: false });
    expect(missing.error).toMatch(/^recording_not_found/);
  });
});

describe('the recording byte format', () => {
  it('writes a header and self-delimited frames', () => {
    const h = encodeHeader(1280, 720, 'vp8');
    expect(new TextDecoder().decode(h.subarray(0, 4))).toBe('HXR1');
    const v = new DataView(h.buffer);
    expect([v.getUint16(4), v.getUint16(6), v.getUint8(8)]).toEqual([1280, 720, 3]);
    const f = encodeFrame(true, 1234.4, new Uint8Array([9, 8, 7]));
    const fv = new DataView(f.buffer);
    expect([fv.getUint8(0), fv.getUint8(1), fv.getUint32(2), fv.getUint32(6)]).toEqual([1, 1, 1234, 3]);
    expect(Array.from(f.subarray(10))).toEqual([9, 8, 7]);
  });

  it('takes whole records only, at least one', () => {
    const q = new RecordQueue();
    q.push(new Uint8Array(5));
    q.push(new Uint8Array(5));
    q.push(new Uint8Array(20));
    expect(q.take(12).length).toBe(10);
    expect(q.take(3).length).toBe(20);
    expect(q.pending).toBe(0);
    expect(q.total).toBe(30);
  });
});
