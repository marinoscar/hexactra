// @vitest-environment jsdom
// The page side of the node's own mouse (E59.13, #1321; E59.15, #1327): `pageOsArm` arms the check and `pageOsCheck` says whether the
// last trusted pointer event the page saw was on the target, and where (in the page and on the screen). A real X pointer on real Chromium
// runs in tests/e2e/os-click.e2e.mjs.
import { afterEach, describe, expect, it } from 'vitest';

import { pageOsArm, pageOsCheck, pageOsDisarm } from '../src/os-input';

type State = { last: { t: EventTarget | null; cx: number; cy: number; sx: number; sy: number } | null };
const state = () => (globalThis as unknown as { __hexactraOs: State }).__hexactraOs;
/** What a trusted move the page saw records (jsdom cannot make a trusted event). */
const sawMoveOn = (t: EventTarget, cx = 10, cy = 20, sx = 110, sy = 220) => {
  state().last = { t, cx, cy, sx, sy };
};

afterEach(() => {
  pageOsDisarm();
  document.body.innerHTML = '';
});

describe('the page check of the real pointer', () => {
  it('reports the event in the page and on the screen', () => {
    document.body.innerHTML = '<button id="go"><span>Continue</span></button>';
    pageOsArm('#go', 10, 20);
    expect(pageOsCheck('#go')).toEqual({ armed: true, hovered: false, last: null });
    sawMoveOn(document.querySelector('#go span')!);
    expect(pageOsCheck('#go')).toEqual({ armed: true, hovered: true, last: { cx: 10, cy: 20, sx: 110, sy: 220 } });
  });

  it('counts a move on the button inside an open shadow root as on its host (a web component)', () => {
    document.body.innerHTML = '<x-send id="enterCodeSendButton"></x-send><button id="other">Other</button>';
    const host = document.getElementById('enterCodeSendButton')!;
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<button><span>Continue</span></button>';
    pageOsArm('#enterCodeSendButton', 0, 0);
    sawMoveOn(root.querySelector('span')!);
    expect(pageOsCheck('#enterCodeSendButton').hovered).toBe(true);
    sawMoveOn(document.getElementById('other')!);
    expect(pageOsCheck('#enterCodeSendButton').hovered).toBe(false);
  });

  it('counts a move on the label of a field as on the field', () => {
    document.body.innerHTML = '<label for="code">Code</label><input id="code">';
    pageOsArm('#code', 0, 0);
    sawMoveOn(document.querySelector('label')!);
    expect(pageOsCheck('#code').hovered).toBe(true);
  });

  it('for a point, needs the move within 3 px of it', () => {
    pageOsArm(null, 100, 50);
    sawMoveOn(document.body, 102, 52);
    expect(pageOsCheck(null).hovered).toBe(true);
    sawMoveOn(document.body, 104, 50);
    expect(pageOsCheck(null).hovered).toBe(false);
  });

  it('is not armed after the step ends', () => {
    pageOsArm(null, 1, 1);
    pageOsDisarm();
    expect(pageOsCheck(null)).toEqual({ armed: false, hovered: false, last: null });
  });
});
