// The live view's feed (#1300): one feed per session shared by every watcher, at most 10 frames a second, stopped when nobody watches,
// the fallback for a node without a live stream, and the frame's bytes taken inline (never fetched or kept as an artifact).
import { FabricError, type FabricClient } from '../src/fabric/fabric.client';
import { LIVE_MAX_FPS, LiveStreamHub, fabricLiveFrameCall, type LiveAnswer, type LiveEvent } from '../src/runner/live-stream';

const frame = (seq: number): LiveAnswer => ({ kind: 'frame', frame: { seq, bytes: Buffer.from(`jpeg-${seq}`), width: 800, height: 600, capturedAt: Date.now() } });
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('LiveStreamHub', () => {
  it('feeds every watcher of a session from one loop, and stops once the last one leaves', async () => {
    const asks: Array<{ session: string; after: number }> = [];
    let seq = 0;
    const hub = new LiveStreamHub(async (session, after) => {
      asks.push({ session, after });
      await tick();
      return frame(++seq);
    }, async () => tick());
    const a: LiveEvent[] = [];
    const b: LiveEvent[] = [];
    const stopA = hub.watch('s1', (e) => a.push(e));
    const stopB = hub.watch('s1', (e) => b.push(e));
    for (let i = 0; i < 10; i += 1) await tick();
    expect(hub.active).toBe(1);
    expect(a.length).toBeGreaterThan(2);
    // The same frames reach both watchers: one feed, not one per page.
    expect(b.map((e) => (e.kind === 'frame' ? e.frame.seq : 0))).toEqual(a.slice(a.length - b.length).map((e) => (e.kind === 'frame' ? e.frame.seq : 0)));
    // Each ask is for the frame after the last one shown.
    expect(asks.slice(1).every((x, i) => x.after === i + 1)).toBe(true);
    stopA();
    stopB();
    const asked = asks.length;
    for (let i = 0; i < 10; i += 1) await tick();
    expect(asks.length).toBeLessThanOrEqual(asked + 1);
    expect(hub.active).toBe(0);
  });

  it('waits between frames so a moving page gives at most 10 a second', async () => {
    const sleeps: number[] = [];
    let seq = 0;
    const hub = new LiveStreamHub(async () => frame(++seq), async (ms) => {
      sleeps.push(ms);
      await tick();
    });
    const stop = hub.watch('s1', () => undefined);
    for (let i = 0; i < 10; i += 1) await tick();
    stop();
    expect(sleeps.length).toBeGreaterThan(0);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(1000 / LIVE_MAX_FPS);
    expect(Math.min(...sleeps)).toBeGreaterThan(1000 / LIVE_MAX_FPS - 20);
  });

  it('tells its watchers when the node has no live stream, and every later watcher at once, without asking again', async () => {
    let asks = 0;
    const hub = new LiveStreamHub(async () => {
      asks += 1;
      return { kind: 'unsupported' };
    }, async () => tick());
    const first: LiveEvent[] = [];
    const stop = hub.watch('old-node', (e) => {
      first.push(e);
      if (e.kind === 'unsupported') stop();
    });
    for (let i = 0; i < 5; i += 1) await tick();
    expect(first).toEqual([{ kind: 'unsupported' }]);
    const later: LiveEvent[] = [];
    hub.watch('old-node', (e) => later.push(e));
    for (let i = 0; i < 5; i += 1) await tick();
    expect(later).toEqual([{ kind: 'unsupported' }]);
    expect(asks).toBe(1);
  });
});

describe('fabricLiveFrameCall', () => {
  function fabric(answer: () => unknown) {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = {
      request: async (method: string, path: string, opts: { body?: unknown } = {}) => {
        calls.push({ method, path, body: opts.body });
        return answer();
      },
      raw: async (method: string, path: string) => {
        calls.push({ method, path });
        throw new Error('a live frame is never fetched as an artifact');
      },
    } as unknown as FabricClient;
    return { client, calls };
  }

  it('asks for live_frame and takes the bytes inline', async () => {
    const f = fabric(() => ({ id: 'op', state: 'succeeded', result: { seq: 4, data: Buffer.from('jpeg').toString('base64'), width: 1280, height: 720, captured_at: 1_000 } }));
    const a = await fabricLiveFrameCall(f.client)('sess', 3);
    expect(a).toEqual({ kind: 'frame', frame: { seq: 4, bytes: Buffer.from('jpeg'), width: 1280, height: 720, capturedAt: 1_000 } });
    expect(f.calls).toEqual([{ method: 'POST', path: '/v1/sessions/sess/actions', body: { action: { type: 'live_frame', after: 3, wait_ms: 800, max_width: 1920, quality: 85 }, timeout_ms: 4_800 } }]);
  });

  it('reads an older agent, extension or control plane as unsupported, and a refusal as a passing failure', async () => {
    const old = [
      () => ({ id: 'op', state: 'failed', error: 'unsupported: this node\'s agent is older than the live_frame action; update the node (hexactra agent update)' }),
      () => ({ id: 'op', state: 'failed', error: 'unsupported action live_frame' }),
      () => {
        throw new FabricError('api', 'invalid_action: unknown variant `live_frame`', 400, 'invalid_action');
      },
    ];
    for (const answer of old) expect(await fabricLiveFrameCall(fabric(answer).client)('sess', 0)).toEqual({ kind: 'unsupported' });
    const refused = () => {
      throw new FabricError('api', 'handoff_pending: a secret is being asked for', 409, 'handoff_pending');
    };
    expect(await fabricLiveFrameCall(fabric(refused).client)('sess', 0)).toEqual({ kind: 'failed' });
    expect(await fabricLiveFrameCall(fabric(() => ({ id: 'op', state: 'succeeded', result: { seq: 2, withheld: true } })).client)('sess', 2)).toEqual({ kind: 'none', withheld: true });
  });
});
