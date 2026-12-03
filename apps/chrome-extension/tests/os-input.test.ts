// Sign-in with the node's own keyboard and mouse (E59.13, #1321): the debugger is held off the tab while the node types, and the
// extension maps a point of the page to the screen. The real chain (xdotool on a display, real Chromium) runs in
// tests/e2e/remote-control.e2e.mjs, "sign-in with the node's own keyboard and mouse".
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HELD, HOLD_MAX_MS, hold, isHeld, isQuiet, quiet, release, resetCdp, send } from '../src/cdp';
import { correctedScreenPoint, screenPoint } from '../src/os-input';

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

  it('corrects the first guess from where the page saw the pointer land', () => {
    expect(correctedScreenPoint({ x: 100, y: 250 }, { cx: 96, cy: 47 }, { x: 100, y: 50 }, 1)).toEqual({ x: 104, y: 253 });
    expect(correctedScreenPoint({ x: 100, y: 250 }, { cx: 96, cy: 47 }, { x: 100, y: 50 }, 2)).toEqual({ x: 108, y: 256 });
  });
});
