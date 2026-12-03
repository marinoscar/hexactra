// The live view's frames (#1300): newest frame, still-page capture, sensitive typing withheld, stops when nobody asks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { STOP_AFTER_MS, liveFrame, liveOnTab, resetLiveView, sensitiveTyping } from '../src/live-view';
import { resetRecorder } from '../src/recorder';

type EventListener = (source: { tabId?: number }, method: string, params: unknown) => void;

function makeChrome(capture: () => unknown = () => ({ data: 'still' })) {
  const events: EventListener[] = [];
  const commands: string[] = [];
  const api = {
    debugger: {
      attach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async (_t: unknown, method: string) => {
        commands.push(method);
        if (method === 'Page.captureScreenshot') return capture();
        return {};
      }),
      onEvent: { addListener: (l: EventListener) => events.push(l) },
      onDetach: { addListener: vi.fn() },
    },
    tabs: { get: vi.fn(async (id: number) => ({ id, windowId: 1 })), onRemoved: { addListener: vi.fn() } },
  };
  const frame = (tabId: number, data: string) => {
    for (const l of events) l({ tabId }, 'Page.screencastFrame', { data, sessionId: 3, metadata: { deviceWidth: 800, deviceHeight: 600, timestamp: Date.now() / 1000 } });
  };
  return { api, commands, frame };
}

let c: ReturnType<typeof makeChrome>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  resetCdp();
  resetRecorder();
  resetLiveView();
  c = makeChrome();
  vi.stubGlobal('chrome', c.api);
});

afterEach(() => {
  resetLiveView();
  vi.useRealTimers();
});

describe('live_frame', () => {
  it('starts a screencast and answers with the first frame newer than `after`, at once', async () => {
    const pending = liveFrame(5, { after: 0, waitMs: 800 });
    await vi.advanceTimersByTimeAsync(10);
    expect(c.commands).toContain('Page.startScreencast');
    c.frame(5, 'one');
    const r = (await pending) as { seq: number; data: string; width: number; mime: string };
    expect(r).toMatchObject({ data: 'one', width: 800, mime: 'image/jpeg' });
    expect(c.commands).toContain('Page.screencastFrameAck');
    // The newest frame wins; an ask behind it gets it without waiting.
    c.frame(5, 'two');
    c.frame(5, 'three');
    const next = (await liveFrame(5, { after: r.seq })) as { data: string };
    expect(next.data).toBe('three');
  });

  it('captures a still page after wait_ms, so a frame comes at least once a second', async () => {
    const pending = liveFrame(5, { after: 0, waitMs: 800 });
    await vi.advanceTimersByTimeAsync(820);
    const r = (await pending) as { data: string };
    expect(r.data).toBe('still');
    expect(c.commands).toContain('Page.captureScreenshot');
  });

  it('keeps and captures nothing while a sensitive value is typed', async () => {
    const first = liveFrame(5, { after: 0 });
    await vi.advanceTimersByTimeAsync(10);
    c.frame(5, 'before');
    const r = (await first) as { seq: number };
    const end = sensitiveTyping();
    const during = liveFrame(5, { after: r.seq, waitMs: 500 });
    await vi.advanceTimersByTimeAsync(10);
    c.frame(5, 'the code being typed');
    await vi.advanceTimersByTimeAsync(600);
    expect(await during).toEqual({ seq: r.seq, withheld: true, tab_id: 5 });
    expect(c.commands.filter((m) => m === 'Page.captureScreenshot')).toHaveLength(0);
    end();
    await vi.advanceTimersByTimeAsync(400);
    c.frame(5, 'after');
    const later = (await liveFrame(5, { after: r.seq })) as { data: string };
    expect(later.data).toBe('after');
  });

  it('stops the screencast when nobody asked for a while', async () => {
    const p = liveFrame(5, { after: 0, waitMs: 200 });
    await vi.advanceTimersByTimeAsync(250);
    await p;
    expect(liveOnTab(5)).toBe(true);
    await vi.advanceTimersByTimeAsync(STOP_AFTER_MS + 300);
    expect(liveOnTab(5)).toBe(false);
    expect(c.commands).toContain('Page.stopScreencast');
  });
});
