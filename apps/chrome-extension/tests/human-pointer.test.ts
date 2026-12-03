// The human pointer (E59.10, #1315): before every trusted click the pointer travels to the point on a short eased path and hovers a
// moment, so a bot sensor that records pointer telemetry sees a mouse moving to the control, not a click from nowhere.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POINTER_STEPS, clickAt, pointerAt, pointerPath, resetCdp } from '../src/cdp';

/** A repeatable random source. */
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

describe('pointerPath', () => {
  it('ends exactly on the target, with 6 to 10 points, moving closer on the whole', () => {
    for (let seed = 1; seed < 50; seed += 1) {
      const from = { x: 10, y: 20 };
      const to = { x: 400, y: 300 };
      const path = pointerPath(from, to, seeded(seed));
      expect(path.length).toBeGreaterThanOrEqual(POINTER_STEPS[0]);
      expect(path.length).toBeLessThanOrEqual(POINTER_STEPS[1]);
      expect(path[path.length - 1]).toEqual(to);
      const d = (p: { x: number; y: number }) => Math.hypot(p.x - to.x, p.y - to.y);
      expect(d(path[0]!)).toBeLessThan(d(from));
      // Bowed at most 12% of the distance (30 px) off the straight line.
      const len = Math.hypot(to.x - from.x, to.y - from.y);
      for (const p of path) {
        const off = Math.abs((to.x - from.x) * (from.y - p.y) - (from.x - p.x) * (to.y - from.y)) / len;
        expect(off).toBeLessThanOrEqual(30.5);
      }
    }
  });

  it('eases in and out: the middle steps are longer than the first and the last', () => {
    const path = pointerPath({ x: 0, y: 0 }, { x: 500, y: 0 }, () => 0.5);
    const steps = path.map((p, i) => (i === 0 ? p.x : p.x - path[i - 1]!.x));
    const mid = steps[Math.floor(steps.length / 2)]!;
    expect(mid).toBeGreaterThan(steps[0]!);
    expect(mid).toBeGreaterThan(steps[steps.length - 1]!);
  });

  it('without a known position, starts from a nearby point 60-140 px away, never off screen', () => {
    for (let seed = 1; seed < 50; seed += 1) {
      const to = { x: 30, y: 30 };
      const path = pointerPath(undefined, to, seeded(seed));
      expect(path[path.length - 1]).toEqual(to);
      for (const p of path) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(Math.hypot(p.x - to.x, p.y - to.y)).toBeLessThanOrEqual(140 + 20);
      }
    }
  });

  it('already there: one move onto the point', () => {
    expect(pointerPath({ x: 5, y: 5 }, { x: 5, y: 5 })).toEqual([{ x: 5, y: 5 }]);
  });
});

describe('clickAt with the human pointer', () => {
  let events: { type: string; x: number; y: number; at: number }[];
  beforeEach(() => {
    resetCdp();
    events = [];
    vi.stubGlobal('chrome', {
      tabs: { get: vi.fn(async (id: number) => ({ id, active: id !== 9 })) },
      debugger: {
        attach: vi.fn(async () => undefined),
        sendCommand: vi.fn(async (_t: unknown, method: string, p: Record<string, unknown>) => {
          if (method === 'Input.dispatchMouseEvent') events.push({ type: String(p.type), x: Number(p.x), y: Number(p.y), at: Date.now() });
          return {};
        }),
        onDetach: { addListener: vi.fn() },
      },
    });
  });

  it('moves, then presses, then releases at the point, in about 150-400 ms, and remembers where the pointer is per tab', async () => {
    const t0 = Date.now();
    await clickAt(7, 300, 200);
    const types = events.map((e) => e.type);
    const moves = types.filter((t) => t === 'mouseMoved').length;
    expect(moves).toBeGreaterThanOrEqual(POINTER_STEPS[0]);
    expect(types).toEqual([...Array(moves).fill('mouseMoved'), 'mousePressed', 'mouseReleased']);
    const press = events[events.length - 2]!;
    expect(press).toMatchObject({ x: 300, y: 200 });
    expect(events[moves - 1]).toMatchObject({ x: 300, y: 200 });
    // The hover: the press comes a moment after the pointer first reached the point.
    const arrived = events.find((e) => e.x === 300 && e.y === 200)!;
    expect(press.at - arrived.at).toBeGreaterThanOrEqual(35);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(120);
    expect(took).toBeLessThan(600);
    expect(pointerAt(7)).toEqual({ x: 300, y: 200 });
    expect(pointerAt(8)).toBeUndefined();

    // The next click starts from there: its first move is on the way from (300, 200) to (600, 200).
    events = [];
    await clickAt(7, 600, 200);
    expect(events[0]!.x).toBeGreaterThan(300);
    expect(events[0]!.x).toBeLessThan(600);
  });

  it('a tab in the background (it draws no frames) gets one move onto the point, then the press and the release', async () => {
    await clickAt(9, 120, 80);
    expect(events.map((e) => e.type)).toEqual(['mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(events.every((e) => e.x === 120 && e.y === 80)).toBe(true);
  });
});
