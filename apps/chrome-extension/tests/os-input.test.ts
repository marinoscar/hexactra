// Sign-in with the node's own keyboard and mouse (E59.13, #1321): the debugger is held off the tab while the node types, and the
// extension maps a point of the page to the screen. The real chain (xdotool on a display, real Chromium) runs in
// tests/e2e/remote-control.e2e.mjs, "sign-in with the node's own keyboard and mouse".
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HELD, HOLD_MAX_MS, hold, isHeld, isQuiet, quiet, release, resetCdp, send } from '../src/cdp';
import { geometryKey, screenPoint, screenScale, viewportOrigin } from '../src/os-input';

let calls: string[];
beforeEach(() => {
  calls = [];
  resetCdp();
  (globalThis as unknown as { chrome: unknown }).chrome = {
    debugger: {
      attach: vi.fn(async () => {
        calls.push('attach');
      }),
      detach: vi.fn(async () => {
        calls.push('detach');
      }),
      sendCommand: vi.fn(async (_t: unknown, method: string) => {
        calls.push(method);
        return {};
      }),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn() },
    },
  };
});

describe('the debugger held off a tab', () => {
  it('detaches, refuses every command while held, and attaches again after release', async () => {
    await send(3, 'Page.enable', {});
    expect(calls).toEqual(['attach', 'Page.enable']);
    await hold(3);
    expect(calls).toEqual(['attach', 'Page.enable', 'detach']);
    expect(isHeld(3)).toBe(true);
    expect(isQuiet(3)).toBe(true);
    await expect(send(3, 'Input.dispatchKeyEvent', {})).rejects.toThrow(HELD);
    // Another tab is not held.
    await send(4, 'Page.enable', {});
    expect(release(3)).toBe(false);
    expect(isHeld(3)).toBe(false);
    await send(3, 'Page.enable', {});
    expect(calls.slice(-2)).toEqual(['attach', 'Page.enable']);
  });

  it('ends by itself after at most a minute, so a lost release never leaves a tab without its debugger', async () => {
    const now = Date.now();
    await hold(5, 10 * 60_000);
    expect(isHeld(5, now + HOLD_MAX_MS - 1_000)).toBe(true);
    expect(isHeld(5, now + HOLD_MAX_MS + 1_000)).toBe(false);
  });

  it('keeps optional debugger use off a tab for a while after the sign-in step (quiet)', () => {
    const now = Date.now();
    quiet(6, 5_000, now);
    expect(isQuiet(6, now + 4_000)).toBe(true);
    expect(isQuiet(6, now + 6_000)).toBe(false);
    quiet(6, 5_000, now);
    quiet(6, 0, now);
    expect(isQuiet(6, now)).toBe(false);
  });
});

describe('a point of the page on the screen', () => {
  // A maximised window at the screen's corner: 1280 x 900, 200 px of tabs and toolbar above a 1280 x 700 page.
  const g = { iw: 1280, ih: 700, dpr: 1, sx: 0, sy: 0, ow: 1280, oh: 900 };

  it('adds the window corner and the bars above the page', () => {
    expect(screenPoint({ x: 100, y: 50 }, g)).toEqual({ x: 100, y: 250 });
    expect(screenPoint({ x: 100, y: 50 }, { ...g, sx: 40, sy: 30 })).toEqual({ x: 140, y: 280 });
  });

  it('takes a side border and page zoom into account', () => {
    // A window with 8 px borders on each side and the bottom: the page is narrower than the window.
    expect(screenPoint({ x: 0, y: 0 }, { ...g, iw: 1264, ow: 1280, oh: 908 })).toEqual({ x: 8, y: 200 });
    // At 150 % zoom the page reports 1.5x fewer CSS pixels and a device pixel ratio of 1.5.
    expect(screenPoint({ x: 100, y: 100 }, { ...g, iw: 1280 / 1.5, ih: 700 / 1.5, dpr: 1.5 }, 1.5)).toEqual({ x: 150, y: 350 });
  });

  it('learns the viewport origin exactly from one mouse event, whichever event of the path it is (E59.15, #1327)', () => {
    // The window at 137,91 with 200 px of bars: the pointer at X 600,500 is client 463,209.
    expect(viewportOrigin({ cx: 463, cy: 209, sx: 600, sy: 500 }, 1, 1)).toEqual({ x: 137, y: 291 });
    // A 150 % screen scale: screenX is in the screen's DIPs (X 600 is 400), client px are 1.5 X pixels.
    expect(viewportOrigin({ cx: 400, cy: 133, sx: 400, sy: 333 }, 1.5, 1.5)).toEqual({ x: 0, y: 499.5 - 199.5 });
    // Page zoom 110 % on top: devicePixelRatio 1.65, the screen's scale still 1.5.
    const o = viewportOrigin({ cx: 363, cy: 121, sx: 400, sy: 333 }, 1.5, 1.65);
    expect(Math.abs(o.x)).toBeLessThan(1.5);
    expect(Math.abs(o.y - 300)).toBeLessThan(1.5);
  });

  it('the screen scale is the device pixel ratio without page zoom', () => {
    expect(screenScale({ ...g, dpr: 1.65 }, 1.1)).toBeCloseTo(1.5);
    expect(screenScale({ ...g, dpr: 1 })).toBe(1);
    expect(screenScale({ ...g, dpr: 0 }, 1)).toBe(1);
  });

  it('keys the learned offset by the window and its geometry: a moved window, a bar above the page or a zoom is another key', () => {
    const k = geometryKey(4, g);
    expect(geometryKey(4, { ...g })).toBe(k);
    expect(geometryKey(5, g)).not.toBe(k);
    expect(geometryKey(4, { ...g, sx: 10 })).not.toBe(k);
    expect(geometryKey(4, { ...g, ih: 666 })).not.toBe(k);
    expect(geometryKey(4, { ...g, dpr: 1.25 })).not.toBe(k);
  });
});
