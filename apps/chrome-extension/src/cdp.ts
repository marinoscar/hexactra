// Chrome DevTools Protocol through chrome.debugger (epic #366).
//
// The agent is a human emulator: its clicks, keys and wheel events must be
// the ones a person makes. Events dispatched with `Input.*` reach the page as
// trusted (`isTrusted: true`), unlike synthetic DOM events; `Runtime.evaluate`
// runs any script, whatever the page's CSP.
//
// Stealth: no CDP domain is `enable`d (pages can detect `Runtime.enable` by
// its side effects), and the host agent launches Chrome with
// `--silent-debugger-extension-api`, so no "is debugging this browser" bar.
//
// One exception (E57.15, #1149; docs/decisions/agent-files.md, section 7):
// an upload to a page with no file input to resolve enables the `Page`
// domain on that one tab for the length of that one `upload_file` action
// (upload.ts, mechanism `chooser`), and disables it in a `finally`. Chrome
// ignores `Page.setInterceptFileChooserDialog` without it, and the
// alternative is the node's native file dialog. `Runtime` is never enabled.
// The same action does the same in the tab's out-of-process frames (a frame
// of another site runs in its own renderer and asks for its own chooser):
// `Target.setAutoAttach` makes them child sessions of the tab's session for
// the length of the action (#1151), and `Page` is enabled there too, then
// disabled and the frames detached in the same `finally`.

const PROTOCOL_VERSION = '1.3';

/** Raised when a tab cannot be driven through the debugger. */
export class CdpError extends Error {}

const attached = new Set<number>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  try {
    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId !== undefined) attached.delete(source.tabId);
    });
  } catch {
    // Tests and old Chrome without onDetach: attach is retried on failure.
  }
}

/** Whether chrome.debugger is available (the manifest grants `debugger`). */
export function cdpAvailable(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.debugger && typeof chrome.debugger.attach === 'function';
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// The hold (E59.13, #1321): while the node agent signs in with the node's own keyboard and mouse, no DevTools client is attached to
// that tab. `hold` detaches the debugger now and refuses every attach until `release` (or until the hold's time runs out, so a lost
// release never leaves a tab without its debugger for long). A command for a held tab fails with a CdpError and never re-attaches;
// the callers' own fallbacks (a screenshot by `captureVisibleTab`, a script click) apply. Commands sent straight through
// `chrome.debugger.sendCommand` (the screencast's acknowledgements) fail by themselves once detached: they never attach.

/** The longest a hold lasts without being renewed: an OS-input step takes seconds; a lost `release` ends here. */
export const HOLD_MAX_MS = 60_000;

const holds = new Map<number, number>();
/** Tabs whose debugger was attached at some moment during their current hold (it must never be: reported, tests). */
const attachedDuringHold = new Set<number>();

/** Whether the debugger is held off a tab now. */
export function isHeld(tabId: number, now = Date.now()): boolean {
  const until = holds.get(tabId);
  if (until === undefined) return false;
  if (now < until) return true;
  holds.delete(tabId);
  return false;
}

/** Detach the debugger from a tab and keep it detached until `release` (at most `ms`). Never throws. */
export async function hold(tabId: number, ms = HOLD_MAX_MS): Promise<void> {
  holds.set(tabId, Date.now() + Math.max(1, Math.min(ms, HOLD_MAX_MS)));
  attachedDuringHold.delete(tabId);
  attached.delete(tabId);
  if (!cdpAvailable()) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Not attached (the usual case on a fresh page), or the tab is gone.
  }
}

/** End a tab's hold: the next command attaches again, lazily. Returns whether the debugger was ever attached during the hold. */
export function release(tabId: number): boolean {
  holds.delete(tabId);
  const was = attachedDuringHold.has(tabId);
  attachedDuringHold.delete(tabId);
  return was;
}

/** Whether a DevTools client (this extension or another) is attached to the tab right now, as Chrome reports it; null if unknown. */
export async function debuggerAttached(tabId: number): Promise<boolean | null> {
  if (!cdpAvailable() || typeof chrome.debugger.getTargets !== 'function') return null;
  try {
    const targets = await chrome.debugger.getTargets();
    const t = targets.find((x) => x.tabId === tabId);
    if (!t) return null;
    if (t.attached && isHeld(tabId)) attachedDuringHold.add(tabId);
    return t.attached;
  } catch {
    return null;
  }
}

const quiets = new Map<number, number>();

/**
 * Keep optional debugger use (a screenshot, accessibility names) off a tab for `ms` (E59.13): the sign-in the node types with its own
 * keyboard goes on between its steps, and a picture can be taken without a DevTools client. Commands that need the debugger still attach.
 */
export function quiet(tabId: number, ms: number, now = Date.now()): void {
  if (ms > 0) quiets.set(tabId, now + Math.min(ms, 10 * 60_000));
  else quiets.delete(tabId);
}

/** Whether optional debugger use is kept off a tab now (`quiet`), or the tab is held. */
export function isQuiet(tabId: number, now = Date.now()): boolean {
  if (isHeld(tabId, now)) return true;
  const until = quiets.get(tabId);
  if (until === undefined) return false;
  if (now < until) return true;
  quiets.delete(tabId);
  return false;
}

/** The error of a command for a held tab. */
export const HELD = 'the debugger is off this tab while the node signs in with its own keyboard and mouse';

async function attach(tabId: number): Promise<void> {
  if (!cdpAvailable()) throw new CdpError('the debugger API is not available (the extension needs the "debugger" permission)');
  if (isHeld(tabId)) throw new CdpError(HELD);
  listen();
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
  } catch (e) {
    if (!/already attached/i.test(message(e))) throw new CdpError(`cannot control this tab: ${message(e)}`);
  }
  // A hold that began while this attach was under way wins: detached again at once.
  if (isHeld(tabId)) {
    await Promise.resolve(chrome.debugger.detach({ tabId })).catch(() => undefined);
    throw new CdpError(HELD);
  }
  attached.add(tabId);
}

/**
 * The longest one CDP command may take before the debugger session is treated as stuck (E54.7, #1088). On a real run on one site, seven
 * debugger-driven actions in a row each waited the host's full 45 s while plain page reads answered in under 300 ms: a command that never
 * answers left the session wedged for the next one too. A command that takes longer than this is abandoned, the tab is detached, and the
 * next command attaches a fresh session.
 */
export const CDP_COMMAND_TIMEOUT_MS = 20_000;

/** A command that did not answer in time (E54.7): the session was dropped, so the next command starts clean. */
async function answered<T>(tabId: number, method: string, pending: Promise<unknown>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      attached.delete(tabId);
      void Promise.resolve()
        .then(() => chrome.debugger.detach({ tabId }))
        .catch(() => undefined);
      reject(new CdpError(`${method}: the page did not answer the debugger in ${Math.round(timeoutMs / 1000)} s; the debugger was reconnected for the next action`));
    }, timeoutMs);
  });
  try {
    return (await Promise.race([pending, late])) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Send one CDP command to a tab, attaching (or re-attaching) as needed. `timeoutMs`: how long it may take (default CDP_COMMAND_TIMEOUT_MS). */
export async function send<T = Record<string, unknown>>(tabId: number, method: string, params?: Record<string, unknown>, timeoutMs = CDP_COMMAND_TIMEOUT_MS): Promise<T> {
  await attach(tabId);
  try {
    return await answered<T>(tabId, method, chrome.debugger.sendCommand({ tabId }, method, params), timeoutMs);
  } catch (e) {
    if (e instanceof CdpError) throw e;
    if (!/not attached|detached|no tab/i.test(message(e))) throw new CdpError(`${method}: ${message(e)}`);
    attached.delete(tabId);
    await attach(tabId);
    try {
      return await answered<T>(tabId, method, chrome.debugger.sendCommand({ tabId }, method, params), timeoutMs);
    } catch (e2) {
      if (e2 instanceof CdpError) throw e2;
      throw new CdpError(`${method}: ${message(e2)}`);
    }
  }
}

/** A tab's debugger target, or one of its child targets (an out-of-process frame) through the tab's own session. */
type Target = chrome.debugger.Debuggee & { sessionId?: string };

/**
 * Send one CDP command to a child target of a tab (`sessionId` from `frameSessions`), or to the tab itself when `sessionId` is
 * undefined. A child session is never re-attached: a frame that went away answers an error.
 */
export async function sendTo<T = Record<string, unknown>>(tabId: number, sessionId: string | undefined, method: string, params?: Record<string, unknown>, timeoutMs = CDP_COMMAND_TIMEOUT_MS): Promise<T> {
  if (sessionId === undefined) return send<T>(tabId, method, params, timeoutMs);
  await attach(tabId);
  try {
    return await answered<T>(tabId, method, chrome.debugger.sendCommand({ tabId, sessionId } as Target, method, params), timeoutMs);
  } catch (e) {
    if (e instanceof CdpError) throw e;
    throw new CdpError(`${method}: ${message(e)}`);
  }
}

/** How long `frameSessions` waits for the frames Chrome reports after auto-attach is switched on. */
export const FRAME_ATTACH_WAIT_MS = 150;

/**
 * The out-of-process frames of a tab (a frame of another site: Chrome runs it in its own renderer, and a command to the tab does
 * not reach it), as child sessions of the tab's debugger session (E57.17, #1151). `releaseFrameSessions` detaches them. Frames of
 * frames are not followed. No domain is enabled by this.
 */
export async function frameSessions(tabId: number): Promise<string[]> {
  const found = new Set<string>();
  const listener = (source: Target, m: string, params?: object) => {
    const p = (params ?? {}) as { sessionId?: string; targetInfo?: { type?: string } };
    if (source.tabId === tabId && source.sessionId === undefined && m === 'Target.attachedToTarget' && p.sessionId && p.targetInfo?.type === 'iframe') found.add(p.sessionId);
  };
  try {
    chrome.debugger.onEvent.addListener(listener);
  } catch {
    return [];
  }
  try {
    await send(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    // Chrome reports the frames that already exist right after the command; give them a moment to arrive.
    await new Promise((r) => setTimeout(r, FRAME_ATTACH_WAIT_MS));
  } finally {
    try {
      chrome.debugger.onEvent.removeListener(listener);
    } catch {
      // nothing to remove
    }
  }
  return [...found];
}

/** Undo `frameSessions`: no more auto-attach, and each child session detached. Never throws. */
export async function releaseFrameSessions(tabId: number, sessions: readonly string[]): Promise<void> {
  await send(tabId, 'Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined);
  for (const sessionId of sessions) await send(tabId, 'Target.detachFromTarget', { sessionId }).catch(() => undefined);
}

/**
 * The next `method` event of a tab or of one of its child sessions, with the session it came from (undefined: the tab itself), or
 * null after `timeoutMs`.
 */
export function waitForSessionEvent<T = Record<string, unknown>>(tabId: number, method: string, timeoutMs: number): { promise: Promise<{ params: T; sessionId: string | undefined } | null>; cancel: () => void } {
  let done: (v: { params: T; sessionId: string | undefined } | null) => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listener = (source: Target, m: string, params?: object) => {
    if (source.tabId === tabId && m === method) finish({ params: (params ?? {}) as T, sessionId: source.sessionId });
  };
  const finish = (v: { params: T; sessionId: string | undefined } | null) => {
    clearTimeout(timer);
    try {
      chrome.debugger.onEvent.removeListener(listener);
    } catch {
      // No event API (tests): nothing to remove.
    }
    done(v);
  };
  const promise = new Promise<{ params: T; sessionId: string | undefined } | null>((resolve) => {
    done = resolve;
  });
  try {
    chrome.debugger.onEvent.addListener(listener);
  } catch {
    // No event API: the wait ends at the timeout.
  }
  timer = setTimeout(() => finish(null), timeoutMs);
  return { promise, cancel: () => finish(null) };
}

/**
 * The next `method` event of a tab, or null after `timeoutMs`. Call it before the command that causes the event; `cancel` stops
 * listening. Most events need their domain enabled (see the stealth note above): only upload.ts waits for one.
 */
export function waitForEvent<T = Record<string, unknown>>(tabId: number, method: string, timeoutMs: number): { promise: Promise<T | null>; cancel: () => void } {
  let done: (v: T | null) => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listener = (source: Target, m: string, params?: object) => {
    if (source.tabId === tabId && source.sessionId === undefined && m === method) finish((params ?? {}) as T);
  };
  const finish = (v: T | null) => {
    clearTimeout(timer);
    try {
      chrome.debugger.onEvent.removeListener(listener);
    } catch {
      // No event API (tests): nothing to remove.
    }
    done(v);
  };
  const promise = new Promise<T | null>((resolve) => {
    done = resolve;
  });
  try {
    chrome.debugger.onEvent.addListener(listener);
  } catch {
    // No event API: the wait ends at the timeout.
  }
  timer = setTimeout(() => finish(null), timeoutMs);
  return { promise, cancel: () => finish(null) };
}

/** Forget the attachment state (tests). */
export function resetCdp() {
  attached.clear();
  holds.clear();
  quiets.clear();
  attachedDuringHold.clear();
  pointers.clear();
  listening = false;
}

// ---------------------------------------------------------------------------
// Input

export type Button = 'left' | 'middle' | 'right';

const MODIFIER_BITS: Record<string, number> = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const BUTTON_BITS: Record<Button, number> = { left: 1, right: 2, middle: 4 };

/** CDP's modifier bitmask for `alt`, `ctrl`, `meta`, `shift`. */
export function modifierMask(modifiers: readonly string[] = []): number {
  return modifiers.reduce((m, k) => m | (MODIFIER_BITS[k] ?? 0), 0);
}

async function mouseEvent(tabId: number, type: string, x: number, y: number, extra: Record<string, unknown> = {}) {
  const r = await send(tabId, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
  pointers.set(tabId, { x, y });
  return r;
}

// ---------------------------------------------------------------------------
// The human pointer (E59.10, #1315): before a trusted click the pointer travels to the point on a short eased path, then rests a
// moment, as a person's mouse does. A bot sensor that records pointer telemetry otherwise sees a click with no movement before it.
// Always on, no setting.

type Point = { x: number; y: number };

/** The last pointer position per tab (where the previous trusted mouse event left it). */
const pointers = new Map<number, Point>();

/** The pointer's last known position in a tab, if any. */
export function pointerAt(tabId: number): Point | undefined {
  return pointers.get(tabId);
}

/** Forget a tab's pointer position (a closed tab, tests). */
export function forgetPointer(tabId?: number) {
  if (tabId === undefined) pointers.clear();
  else pointers.delete(tabId);
}

/** How the path is bounded: 6 to 10 moves, 12–28 ms apart, then a 40–90 ms hover: about 150–400 ms in all. */
export const POINTER_STEPS: readonly [number, number] = [6, 10];
export const POINTER_STEP_MS: readonly [number, number] = [12, 28];
export const POINTER_HOVER_MS: readonly [number, number] = [40, 90];

const between = (range: readonly [number, number], r: number) => range[0] + r * (range[1] - range[0]);

/**
 * The points of a pointer path from `from` to `to` (both included only at the end: the first point is one step along). Eased in and
 * out (smoothstep), bowed a little to one side (at most 12% of the distance, 30 px), never below 0. `random` is injectable for tests.
 * Without `from`, the path starts at a nearby point 60–140 px away in a random direction.
 */
export function pointerPath(from: Point | undefined, to: Point, random: () => number = Math.random): Point[] {
  let start = from;
  if (!start) {
    const angle = random() * 2 * Math.PI;
    const dist = 60 + random() * 80;
    start = { x: Math.max(0, to.x + Math.cos(angle) * dist), y: Math.max(0, to.y + Math.sin(angle) * dist) };
  }
  const steps = Math.round(between(POINTER_STEPS, random()));
  const dx = to.x - start.x;
  const dy = to.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return [{ x: to.x, y: to.y }];
  const bow = (random() - 0.5) * 2 * Math.min(len * 0.12, 30);
  const nx = -dy / len;
  const ny = dx / len;
  const out: Point[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const e = t * t * (3 - 2 * t);
    const arc = Math.sin(Math.PI * t) * bow;
    const x = i === steps ? to.x : start.x + dx * e + nx * arc;
    const y = i === steps ? to.y : start.y + dy * e + ny * arc;
    out.push({ x: Math.max(0, Math.round(x * 10) / 10), y: Math.max(0, Math.round(y * 10) / 10) });
  }
  return out;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether a tab is shown in its window. A background tab draws no frames, so each mouse event to it waits up to a second for one. */
async function shown(tabId: number): Promise<boolean> {
  try {
    const t = await chrome.tabs.get(tabId);
    return t.active !== false;
  } catch {
    return true;
  }
}

/**
 * Move the pointer to a point along a human path, then hover a moment (trusted `mouseMoved` events). A tab in the background (nobody
 * sees it, and it draws no frames) gets one move onto the point, as before E59.10.
 */
export async function moveTo(tabId: number, x: number, y: number, modifiers = 0) {
  if (!(await shown(tabId))) {
    await mouseEvent(tabId, 'mouseMoved', x, y, { button: 'none', modifiers });
    return;
  }
  // The moves go out at a person's pace without waiting for each one's answer (E59.14, #1323): Chrome answers a move only once the page
  // handled it, at its next frame, so on a page that draws frames slowly (AT&T's sign-in) waiting for each one made a click take 7-9 s.
  // The answers are awaited together before the press; the browser hands input to the page in the order it was sent.
  await attach(tabId);
  const sent: Promise<unknown>[] = [];
  for (const p of pointerPath(pointers.get(tabId), { x, y })) {
    const move = mouseEvent(tabId, 'mouseMoved', p.x, p.y, { button: 'none', modifiers });
    move.catch(() => undefined); // read below, after the path
    sent.push(move);
    await wait(between(POINTER_STEP_MS, Math.random()));
  }
  const hover = wait(between(POINTER_HOVER_MS, Math.random()));
  const answers = await Promise.allSettled(sent);
  await hover;
  const failed = answers.find((a): a is PromiseRejectedResult => a.status === 'rejected');
  if (failed) throw failed.reason;
  pointers.set(tabId, { x, y });
}

/** A trusted click (or double/triple click) at viewport CSS pixels, after the pointer travelled there (E59.10). */
export async function clickAt(tabId: number, x: number, y: number, opts: { button?: Button; clickCount?: number; modifiers?: string[] } = {}) {
  await moveTo(tabId, x, y, modifierMask(opts.modifiers));
  await pressAt(tabId, x, y, opts);
}

/**
 * The press and release of a click where the pointer already is, or one step away (E59.10): the caller moved it there with `moveTo` and
 * looked again where the element is now. One `mouseMoved` onto the point when the pointer is not on it, then the press and the release.
 */
export async function pressAt(tabId: number, x: number, y: number, opts: { button?: Button; clickCount?: number; modifiers?: string[] } = {}) {
  const button = opts.button ?? 'left';
  const modifiers = modifierMask(opts.modifiers);
  const clicks = opts.clickCount ?? 1;
  // A move onto the point only when the pointer is not there yet (E59.14): each move costs the page a frame.
  const at = pointers.get(tabId);
  if (!at || at.x !== x || at.y !== y) await mouseEvent(tabId, 'mouseMoved', x, y, { button: 'none', modifiers });
  for (let n = 1; n <= clicks; n++) {
    await mouseEvent(tabId, 'mousePressed', x, y, { button, buttons: BUTTON_BITS[button], clickCount: n, modifiers });
    await mouseEvent(tabId, 'mouseReleased', x, y, { button, buttons: 0, clickCount: n, modifiers });
  }
}

/** A trusted pointer move, press or release. */
export async function mouse(tabId: number, op: 'move' | 'down' | 'up', x: number, y: number, button: Button = 'left') {
  if (op === 'move') return mouseEvent(tabId, 'mouseMoved', x, y, { button: 'none' });
  if (op === 'down') return mouseEvent(tabId, 'mousePressed', x, y, { button, buttons: BUTTON_BITS[button], clickCount: 1 });
  return mouseEvent(tabId, 'mouseReleased', x, y, { button, buttons: 0, clickCount: 1 });
}

/** A trusted drag with intermediate moves, as a hand would make it. */
export async function drag(tabId: number, from: { x: number; y: number }, to: { x: number; y: number }, steps = 10) {
  await mouseEvent(tabId, 'mouseMoved', from.x, from.y, { button: 'none' });
  await mouseEvent(tabId, 'mousePressed', from.x, from.y, { button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(from.x + ((to.x - from.x) * i) / steps);
    const y = Math.round(from.y + ((to.y - from.y) * i) / steps);
    await mouseEvent(tabId, 'mouseMoved', x, y, { button: 'left', buttons: 1 });
  }
  await mouseEvent(tabId, 'mouseReleased', to.x, to.y, { button: 'left', buttons: 0, clickCount: 1 });
}

/** A trusted mouse-wheel scroll at a point. */
export function wheel(tabId: number, x: number, y: number, dx: number, dy: number) {
  return mouseEvent(tabId, 'mouseWheel', x, y, { deltaX: dx, deltaY: dy });
}

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, [code: string, keyCode: number, text?: string]> = {
  Enter: ['Enter', 13, '\r'],
  Tab: ['Tab', 9],
  Escape: ['Escape', 27],
  Backspace: ['Backspace', 8],
  Delete: ['Delete', 46],
  Insert: ['Insert', 45],
  Home: ['Home', 36],
  End: ['End', 35],
  PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34],
  ArrowUp: ['ArrowUp', 38],
  ArrowDown: ['ArrowDown', 40],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowRight: ['ArrowRight', 39],
  ' ': ['Space', 32, ' '],
  Space: ['Space', 32, ' '],
  Shift: ['ShiftLeft', 16],
  Control: ['ControlLeft', 17],
  Alt: ['AltLeft', 18],
  Meta: ['MetaLeft', 91],
  CapsLock: ['CapsLock', 20],
  ContextMenu: ['ContextMenu', 93],
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`F${i}`] = [`F${i}`, 111 + i];

const ALIASES: Record<string, string> = { Esc: 'Escape', Return: 'Enter', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Del: 'Delete' };

/** The DOM key definition of a key name (`Enter`, `a`, `F5`, `ArrowDown`). */
export function keyDef(name: string): KeyDef {
  const key = ALIASES[name] ?? name;
  const named = NAMED_KEYS[key];
  if (named) return { key: key === 'Space' ? ' ' : key, code: named[0], keyCode: named[1], text: named[2] };
  if ([...key].length === 1) {
    const upper = key.toUpperCase();
    if (/[A-Z]/.test(upper)) return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key };
    if (/[0-9]/.test(key)) return { key, code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key };
    return { key, code: '', keyCode: 0, text: key };
  }
  throw new CdpError(`unknown key ${JSON.stringify(name)}`);
}

/** One trusted key press with modifiers. */
export async function pressKey(tabId: number, name: string, modifiers: string[] = []) {
  const def = keyDef(name);
  const mask = modifierMask(modifiers);
  // A chord with ctrl/alt/meta produces no text (it is a shortcut).
  const text = mask & (1 | 2 | 4) ? undefined : (mask & 8 && def.text ? def.text.toUpperCase() : def.text);
  const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers: mask };
  await send(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: def.text } : {}) });
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Above this length, text is inserted at once rather than key by key. */
export const KEY_BY_KEY_MAX = 300;

/**
 * Trusted typing at the focus: key events per character, or one insert for long text.
 * `beforeKey` runs before the insert and before each character (the origin guard of a sensitive typing): when it throws,
 * the rest is not typed.
 */
export async function typeText(tabId: number, text: string, beforeKey?: () => Promise<void>) {
  if (text.length > KEY_BY_KEY_MAX) {
    await beforeKey?.();
    await send(tabId, 'Input.insertText', { text });
    return;
  }
  for (const ch of text) {
    await beforeKey?.();
    if (ch === '\n') {
      await pressKey(tabId, 'Enter');
    } else if (ch === '\t') {
      await pressKey(tabId, 'Tab');
    } else {
      const def = [...ch].length === 1 && /[a-zA-Z0-9]/.test(ch) ? keyDef(ch) : { key: ch, code: '', keyCode: 0 };
      await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, text: ch, unmodifiedText: ch });
      await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode });
    }
  }
}

// ---------------------------------------------------------------------------
// Script and capture

interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
}

/**
 * Run JavaScript in the page's main world; returns its JSON value.
 * `timeoutMs` terminates a script that runs synchronously for longer, so a
 * runaway loop cannot freeze the tab for every later action (#382).
 */
export async function evaluate(tabId: number, script: string, awaitPromise: boolean, timeoutMs?: number) {
  // A script may run as long as its own budget; the debugger gets 2 s more before the session counts as stuck (E54.7).
  const commandMs = timeoutMs !== undefined ? Math.max(1, Math.floor(timeoutMs)) + 2_000 : CDP_COMMAND_TIMEOUT_MS * 2;
  const r = await send<{ result?: RemoteObject; exceptionDetails?: { text?: string; exception?: RemoteObject } }>(tabId, 'Runtime.evaluate', {
    expression: script,
    returnByValue: true,
    awaitPromise,
    userGesture: true,
    // REPL mode: top-level await and the last expression's value, like the console.
    replMode: true,
    allowUnsafeEvalBlockedByCSP: true,
    ...(timeoutMs !== undefined ? { timeout: Math.max(1, Math.floor(timeoutMs)) } : {}),
  }, commandMs);
  if (r.exceptionDetails) {
    const ex = r.exceptionDetails.exception;
    throw new CdpError(`script threw: ${ex?.description ?? ex?.value ?? r.exceptionDetails.text ?? 'an exception'}`);
  }
  const res = r.result ?? {};
  return {
    value: res.value ?? (res.unserializableValue !== undefined ? res.unserializableValue : null),
    type: res.subtype ?? res.type ?? 'undefined',
    ...(res.value === undefined && res.description ? { description: res.description } : {}),
  };
}

/** At most this many unnamed marks are named from the accessibility tree per screenshot (E55.2): two commands each. */
export const MAX_AX_LOOKUPS = 20;

/** Finds the elements the inspector marks tagged (`data-hexactra-mark`), through open shadow roots and same-origin frames, in `ns` order. */
const TAGGED = `(ns) => {
  const out = ns.map(() => null);
  const seen = new Set();
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      const n = el.getAttribute('data-hexactra-mark');
      if (n !== null) { const i = ns.indexOf(Number(n)); if (i >= 0) out[i] = el; }
      if (el.shadowRoot && !seen.has(el.shadowRoot)) { seen.add(el.shadowRoot); walk(el.shadowRoot); }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') { let d = null; try { d = el.contentDocument; } catch (e) { d = null; } if (d && !seen.has(d)) { seen.add(d); walk(d); } }
    }
  };
  walk(document);
  return out;
}`;

type AxValue = { value?: unknown };
type AxNode = { ignored?: boolean; role?: AxValue; name?: AxValue };

/**
 * Chrome's own accessible name and role of the marks the page could not name (E55.2), from its accessibility tree: the name a screen
 * reader would announce (an icon button's tooltip, a label Chrome computes). Reads only; a mark Chrome cannot name either is left out.
 */
export async function axNames(tabId: number, ns: number[]): Promise<Map<number, { name: string; role?: string }>> {
  const out = new Map<number, { name: string; role?: string }>();
  const wanted = ns.slice(0, MAX_AX_LOOKUPS);
  if (!wanted.length) return out;
  const list = await send<{ result?: { objectId?: string } }>(tabId, 'Runtime.evaluate', { expression: `(${TAGGED})(${JSON.stringify(wanted)})`, returnByValue: false });
  const arrayId = list.result?.objectId;
  if (!arrayId) return out;
  try {
    const props = await send<{ result?: { name: string; value?: { objectId?: string } }[] }>(tabId, 'Runtime.getProperties', { objectId: arrayId, ownProperties: true });
    for (const p of props.result ?? []) {
      const i = Number(p.name);
      const id = p.value?.objectId;
      if (!Number.isInteger(i) || i < 0 || i >= wanted.length || !id) continue;
      try {
        const ax = await send<{ nodes?: AxNode[] }>(tabId, 'Accessibility.getPartialAXTree', { objectId: id, fetchRelatives: false });
        const node = (ax.nodes ?? []).find((x) => !x.ignored) ?? ax.nodes?.[0];
        const name = typeof node?.name?.value === 'string' ? node.name.value.replace(/\s+/g, ' ').trim() : '';
        const role = typeof node?.role?.value === 'string' ? node.role.value : undefined;
        if (name) out.set(wanted[i]!, { name: name.slice(0, 120), ...(role && role !== 'generic' && role !== 'none' ? { role } : {}) });
      } catch {
        // One element Chrome cannot describe: the others still are.
      }
    }
  } finally {
    await send(tabId, 'Runtime.releaseObject', { objectId: arrayId }).catch(() => undefined);
  }
  return out;
}

/** A JPEG of the tab's viewport, base64 (device pixels). */
export async function captureViewport(tabId: number): Promise<string> {
  const r = await send<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 80, fromSurface: true });
  return r.data;
}
