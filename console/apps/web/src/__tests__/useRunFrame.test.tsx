// The live browser picture (#1300): a stream of frames first, the 2 s screenshot when the node has no stream, nothing while hidden.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LiveStreamReader, type LiveStreamMessage } from '../live';

const live = vi.hoisted(() => ({
  open: [] as Array<{ id: string; onMessage: (m: LiveStreamMessage) => void; onClose: (why: 'fallback' | 'end' | 'error') => void; closed: boolean }>,
  shots: 0,
}));
vi.mock('../live', async (original) => ({
  ...(await original<object>()),
  openRunLiveStream: (id: string, onMessage: (m: LiveStreamMessage) => void, onClose: (why: 'fallback' | 'end' | 'error') => void) => {
    const s = { id, onMessage, onClose, closed: false };
    live.open.push(s);
    return () => void (s.closed = true);
  },
  fetchRunScreenshot: async () => {
    live.shots += 1;
    return `blob:shot-${live.shots}`;
  },
}));

import { useRunFrame } from '../components/useRunFrame';

let urls = 0;
beforeEach(() => {
  vi.useFakeTimers();
  live.open.length = 0;
  live.shots = 0;
  urls = 0;
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:frame-${++urls}`, revokeObjectURL: () => undefined }));
});
afterEach(() => {
  vi.useRealTimers();
});

const frame = (seq: number): LiveStreamMessage => ({ type: 'frame', seq, width: 800, height: 600, capturedAt: Date.now(), image: new Blob(['x']) });

describe('useRunFrame', () => {
  it('shows the stream frame by frame and asks for no screenshot', async () => {
    const { result, unmount } = renderHook(() => useRunFrame('run-1', true, 2_000));
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(live.open).toHaveLength(1);
    act(() => live.open[0]!.onMessage(frame(1)));
    expect(result.current).toMatchObject({ src: 'blob:frame-1', streaming: true, failing: false });
    act(() => live.open[0]!.onMessage(frame(2)));
    expect(result.current.src).toBe('blob:frame-2');
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(live.shots).toBe(0);
    unmount();
    expect(live.open[0]!.closed).toBe(true);
  });

  it('falls back to the screenshot every 2 s for a node without a live stream', async () => {
    const { result } = renderHook(() => useRunFrame('run-1', true, 2_000));
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    act(() => live.open[0]!.onClose('fallback'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(result.current).toMatchObject({ src: 'blob:shot-1', streaming: false });
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    expect(live.shots).toBe(2);
    expect(live.open).toHaveLength(1);
  });

  it('opens nothing while disabled, and closes the stream when the tab is hidden', async () => {
    renderHook(() => useRunFrame('run-1', false, 2_000));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(live.open).toHaveLength(0);
    renderHook(() => useRunFrame('run-2', true, 2_000));
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(live.open).toHaveLength(1);
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(live.open[0]!.closed).toBe(true);
    hidden.mockReturnValue('visible');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(live.open).toHaveLength(2);
  });
});

describe('LiveStreamReader', () => {
  it('reads frames split across chunks, and the fallback message', () => {
    const msg = (head: object, body?: Uint8Array) => {
      const json = new TextEncoder().encode(JSON.stringify(body ? { ...head, size: body.length } : head));
      const out = new Uint8Array(4 + json.length + (body?.length ?? 0));
      new DataView(out.buffer).setUint32(0, json.length);
      out.set(json, 4);
      if (body) out.set(body, 4 + json.length);
      return out;
    };
    const all = new Uint8Array([...msg({ type: 'frame', seq: 3, width: 10, height: 20, capturedAt: 5 }, new Uint8Array([0xff, 0xd8, 0xff])), ...msg({ type: 'keepalive' }), ...msg({ type: 'fallback', reason: 'node_outdated' })]);
    const r = new LiveStreamReader();
    const got = [...r.push(all.subarray(0, 7)), ...r.push(all.subarray(7, 30)), ...r.push(all.subarray(30))];
    expect(got.map((m) => m.type)).toEqual(['frame', 'fallback']);
    expect(got[0]).toMatchObject({ seq: 3, width: 10, height: 20, capturedAt: 5 });
    expect((got[0] as { image: Blob }).image.size).toBe(3);
  });
});
