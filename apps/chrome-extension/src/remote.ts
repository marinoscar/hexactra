// Remote control bridge (epic #173).
//
// The service worker connects to the native messaging host
// `com.hexactra.nativehost`, which relays frames to the local Hexactra host
// agent. The agent sends bounded actions (see crates/hexactra-core/src/remote.rs);
// this module executes them with chrome.tabs / chrome.scripting, and with
// chrome.debugger (cdp.ts) for trusted input, JavaScript and capture (#366).
//
// Wire format (both directions are JSON objects):
//   agent -> extension: { "type": "request", "id": string, "action": RemoteAction, "deadline_ms": number, "allowed_domains"?: string[], "session_id"?: string,
//                         "browser_mode"?: "unattended" | "attended", "max_file_bytes"?: number }  (the last two: downloads, #1144)
//   agent -> extension: { "type": "session_closed", "session_id": string }  (the session ended: its tabs are forgotten, #1142)
//   extension -> agent: { "type": "response", "id": string, "ok": boolean, "result"?: any, "error"?: string,
//                         "navigation_blocked"?: [...], "downloads_started"?: [{ "download_id", "name", "total_bytes"? }] }
//   extension -> agent: { "type": "hello", "version": string }
//   agent <-> extension: { "type": "ping" } / { "type": "pong" }
//   agent -> extension: { "type": "check_signin" }  (every 10 minutes, E48)
//   extension -> agent: { "type": "profile_status", "signin": SigninState, "accounts": [{ "provider", "email", "state" }] }
//   agent -> extension: { "type": "check_update" }  (right after the agent started the browser, before any request, #1255)
//   extension -> agent: { "type": "update_check", "result": { "status": string }, "version"?: string }

import { applyAllowedDomains, currentAllowed, recordBlocked, takeBlocked, urlAllowed, urlHost, type BlockedNavigation } from './site-policy.js';
import * as cdp from './cdp.js';
import { recordPause, recordPull, recordStart, recordStop } from './recorder.js';
import { liveFrame, sensitiveTyping } from './live-view.js';
import { isGoogleAccountsUrl, reportSignin } from './signin.js';
import { MASK_ID, MASK_UNAVAILABLE, MAX_MASK_BOXES, loadSensitivePatterns, maskText, pageClearMask, pageMask, pageNextFrame, type MaskPattern } from './mask.js';
import { pageWebauthnArm, pageWebauthnPending, pageWebauthnResolve, type BuiltCredential } from './webauthn.js';
import { rememberTyped, scrubTyped } from './typed-secrets.js';
import { geometryKey, pageOsArm, pageOsCheck, pageOsDisarm, pageOsFocus, screenPoint, screenScale, type PageGeometry } from './os-input.js';
import { own, readSessionId, sessionClosed, startSessionTabs } from './session-tabs.js';
import {
  cancelDownload,
  downloadsSessionClosed,
  pollDownloads,
  releaseDownload,
  saveDialogState,
  setDownloadPolicy,
  startDownload,
  startDownloads,
  takeStarted,
  type DownloadStarted,
} from './downloads.js';
import { PRINT_PDF_TIMEOUT_MS, printPdf } from './print-pdf.js';
import { checkUpdate, disarmUpdate, startUpdateWatch } from './update-check.js';
import { UploadError, uploadCheck, uploadSet, type UploadCheckAction, type UploadSetAction, type UploadTarget } from './upload.js';

export const NATIVE_HOST_NAME = 'com.hexactra.nativehost';

type Button = 'left' | 'middle' | 'right';

export type RemoteAction =
  | { type: 'navigate'; url: string; tab_id?: number }
  | { type: 'click'; selector: string; tab_id?: number }
  | { type: 'type'; selector: string; text: string; clear?: boolean; submit?: boolean; sensitive?: boolean; expect_origin?: string; tab_id?: number }
  | { type: 'press'; key: string; selector?: string; tab_id?: number }
  | { type: 'scroll'; dx?: number; dy?: number; selector?: string; tab_id?: number }
  | { type: 'screenshot'; marks?: boolean; mask?: boolean; deep?: boolean; tab_id?: number }
  | { type: 'evaluate'; script: string; await_promise?: boolean; tab_id?: number }
  | { type: 'click_at'; x: number; y: number; button?: Button; click_count?: number; modifiers?: string[]; report?: boolean; tab_id?: number }
  | { type: 'inspect'; x: number; y: number; tab_id?: number }
  | { type: 'mouse'; op: 'move' | 'down' | 'up'; x: number; y: number; button?: Button; tab_id?: number }
  | { type: 'drag'; from_x: number; from_y: number; to_x: number; to_y: number; steps?: number; tab_id?: number }
  | { type: 'scroll_at'; x: number; y: number; dx?: number; dy?: number; tab_id?: number }
  | { type: 'type_keys'; text: string; sensitive?: boolean; expect_origin?: string; tab_id?: number }
  | { type: 'key'; key: string; modifiers?: string[]; tab_id?: number }
  | { type: 'text'; selector?: string; max_chars?: number; tab_id?: number }
  | { type: 'elements'; max_elements?: number; tab_id?: number }
  | { type: 'wait_for'; selector: string; timeout_ms?: number; tab_id?: number }
  | { type: 'tabs' }
  | { type: 'new_tab'; url?: string }
  | { type: 'activate_tab'; tab_id: number }
  | { type: 'close_tab'; tab_id: number }
  | { type: 'back'; tab_id?: number }
  | { type: 'forward'; tab_id?: number }
  | { type: 'reload'; tab_id?: number }
  | { type: 'record_start'; max_width?: number; quality?: number; tab_id?: number }
  | { type: 'record_pull'; recording_id: string }
  | { type: 'live_frame'; after?: number; wait_ms?: number; max_width?: number; quality?: number; tab_id?: number }
  | { type: 'record_pause'; recording_id: string; paused: boolean }
  | { type: 'record_stop'; recording_id: string }
  // Downloads (E57.10, #1144): answered from the registry in downloads.ts, always for the frame's session.
  | { type: 'downloads_poll'; since?: number }
  | { type: 'download_url'; url: string }
  | { type: 'download_cancel'; download_id: number }
  | { type: 'download_release'; download_id: number }
  // The page as a PDF (E57.14, #1148): saved as a download of the session, never returned inline.
  | { type: 'print_pdf'; landscape?: boolean; background?: boolean; tab_id?: number }
  // Sent only by the host agent, before it answers a native Save dialog (`save_dialog_accept`, #1148).
  | { type: 'save_dialog_state' }
  // Sent only by the host agent, around a sign-in it types and clicks with the node's own keyboard and mouse (E59.13, #1321).
  | OsAction
  // Uploads (E57.15): sent only by the host agent, which staged the files, for an `upload_file` action.
  | UploadSetAction
  | UploadCheckAction
  // Hexactra passkeys (E47.4): queued only by the control plane inside passkey_sign_in / passkey_create.
  | { type: 'webauthn_arm'; kind: 'get' | 'create'; tab_id?: number }
  | { type: 'webauthn_pending'; wait_ms: number; tab_id?: number }
  | { type: 'webauthn_resolve'; request_id: string; credential?: BuiltCredential | null; passthrough?: boolean; tab_id?: number };

/**
 * The steps the host agent asks for while it signs in with the node's own keyboard and mouse (E59.13, #1321). None types or clicks: the
 * agent does, through the node's display, with this tab's debugger held off (cdp.ts, `hold`).
 * - `os_begin`: the debugger off the tab, the tab in front and its window focused; for a secret, the live view keeps no frame until
 *   `os_end`, and `remember` is scrubbed from later reads as a fabric-typed secret is.
 * - `os_target`: where the element (or a viewport point) is on the screen, and arm the check that the real pointer reached it; with
 *   the screen's scale and the window's geometry key, so the agent can learn the viewport's exact place from a mouse event (E59.15).
 * - `os_check`: the origin guard, whether the tab is in front, whether the pointer reached the target, whether the field has the focus;
 *   with `landed`, what the field holds now (flags only), as a trusted typing checks it.
 * - `os_focus`: the origin guard, then the field's focus by script, once (#1487): only after two real clicks did not focus it (a focus
 *   trap). No key, no value read; the node still types with its own keyboard.
 * - `os_boxes` (E61.21, #1640): a code field split into boxes (E49.1), typed by the node. `prepare` finds the group of the target for a
 *   text of `chars` characters and empties it (`{ group: 0 }`: not split, type as any field); `at` says whether the box that character
 *   number `at` belongs to has the focus (`here`), another box or nothing has it (`near`), or something outside the group does (`away`),
 *   and with `focus` gives a `near` one the focus by script; `verify` says whether the boxes hold the text. Counts and flags only.
 * - `os_end`: the debugger may attach again; `quiet_ms`: screenshots of this tab keep off the debugger that long (the sign-in goes on).
 */
export type OsAction =
  | { type: 'os_begin'; tab_id?: number; expect_origin?: string; sensitive?: boolean; remember?: string }
  | { type: 'os_target'; tab_id?: number; selector?: string; x?: number; y?: number; expect_origin?: string }
  | { type: 'os_check'; tab_id?: number; selector?: string; expect_origin?: string; after_typing?: boolean; focus?: boolean; landed?: { text: string; clear: boolean } }
  | { type: 'os_focus'; tab_id?: number; selector: string; expect_origin?: string }
  | { type: 'os_boxes'; op: 'prepare'; tab_id?: number; selector: string; chars: number; expect_origin?: string }
  | { type: 'os_boxes'; op: 'at'; tab_id?: number; selector: string; chars: number; at: number; focus?: boolean; expect_origin?: string }
  | { type: 'os_boxes'; op: 'verify'; tab_id?: number; selector: string; text: string; focus_last?: boolean; expect_origin?: string }
  | { type: 'os_end'; tab_id?: number; quiet_ms?: number };

/** How long an armed tab holds its next WebAuthn request for the control plane (E47.4). */
export const WEBAUTHN_HOLD_MS = 15_000;
const WEBAUTHN_POLL_MS = 200;

export interface BridgeRequest {
  type: 'request';
  id: string;
  action: RemoteAction;
  deadline_ms?: number;
  /** The session's allowed sites (#508); empty or absent: any site. */
  allowed_domains?: string[];
  /**
   * The fabric session the action belongs to (E57.8, #1142). Absent from an
   * older agent, and for an action the agent runs for itself: the action
   * runs the same, and no tab is recorded for any session.
   */
  session_id?: string;
  /** How this node's Chrome is run (#1144): decides what happens to a download no session owns. */
  browser_mode?: string;
  /** The largest file a session may download here, in bytes (#1144). */
  max_file_bytes?: number;
}

export interface BridgeResponse {
  type: 'response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** Top-level navigations blocked under the allowed sites since the last action (#508). */
  navigation_blocked?: BlockedNavigation[];
  /** Downloads attributed to the request's session that began since its previous action (#1144). */
  downloads_started?: DownloadStarted[];
}

/** Error raised for an action that cannot be performed. */
export class ActionError extends Error {}

const DEFAULT_NAV_TIMEOUT_MS = 30_000;
const DEFAULT_TEXT_CHARS = 20_000;
const DEFAULT_MAX_ELEMENTS = 150;

/**
 * Any URL a person could type may be opened, except `javascript:` (use the
 * evaluate action). Mirrors check_navigable_url in Rust.
 */
export function isNavigableUrl(url: string): boolean {
  try {
    const u = new URL(url.trim());
    if (u.protocol === 'javascript:') return false;
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.host.length === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function remaining(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

async function resolveTab(tabId?: number): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number') {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      throw new ActionError(`no tab with id ${tabId}`);
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id === undefined) {
    const [any] = await chrome.tabs.query({ active: true });
    if (any?.id === undefined) throw new ActionError('no active tab');
    return any;
  }
  return tab;
}

/** The `origin_mismatch` refusal of the origin guard: the error text the control plane maps to its `origin_mismatch` code. */
export const ORIGIN_MISMATCH = 'origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed';

/** `scheme://host[:port]` of a URL, or null when it has none (about:blank, data:, an unreadable URL). */
export function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const o = new URL(url).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

/**
 * The origin guard of a sensitive `type` / `type_keys` (E37.10, #625): the
 * control plane sends the origin it verified as `expect_origin`, and the tab's
 * top-level document must still be on it now. A tab that moved (a redirect, a
 * script, a click) types nothing. Without `expect_origin` (an ordinary `type`)
 * there is no check. The tab's URL is not echoed: it can carry a token.
 */
export function assertTabOrigin(tab: { url?: string }, expect: string | undefined, message: string = ORIGIN_MISMATCH): void {
  if (expect === undefined) return;
  if (originOf(tab.url) !== originOf(expect)) throw new ActionError(message);
}

/** The origin guard after the value was typed: it says so, because only a refusal before typing may say "nothing was typed" (#1178). */
export const ORIGIN_MISMATCH_AFTER_TYPING = 'origin_mismatch: the tab left the page the value was released for after it was typed; nothing was submitted';

/** Wait until a tab finishes loading (status "complete") or the deadline passes. */
export function waitForTabComplete(tabId: number, timeoutMs: number): Promise<chrome.tabs.Tab> {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      fn();
    };
    const listener = (id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (id === tabId && info.status === 'complete') finish(() => resolve(tab));
    };
    const timer = setTimeout(
      () => finish(() => reject(new ActionError('page did not finish loading in time'))),
      timeoutMs,
    );
    chrome.tabs.onUpdated.addListener(listener);
    // The load may already be complete (e.g. same-document navigation).
    setTimeout(() => {
      chrome.tabs
        .get(tabId)
        .then((t) => {
          if (t.status === 'complete') finish(() => resolve(t));
        })
        .catch(() => undefined);
    }, 250);
  });
}

/** Run a page function in a tab and return its result, mapping injection errors. */
async function inPage<A extends unknown[], R>(
  tabId: number,
  func: (...args: A) => R,
  args: A,
): Promise<Awaited<R>> {
  let results: chrome.scripting.InjectionResult<Awaited<R>>[];
  try {
    // A deep selector (E55.1) needs its resolver in the frame first: the page function calls it.
    if (args.some((a) => typeof a === 'string' && a.includes('>>>'))) {
      await chrome.scripting.executeScript({ target: { tabId }, func: installDeepQuery, args: [] });
    }
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: func as unknown as () => R,
      args: args as unknown as [],
    }) as chrome.scripting.InjectionResult<Awaited<R>>[];
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ActionError(`cannot act on this page: ${msg}`);
  }
  const first = results?.[0] as (chrome.scripting.InjectionResult<Awaited<R>> & { error?: unknown }) | undefined;
  if (!first) throw new ActionError('script returned no result');
  if (first.error) throw new ActionError(String((first.error as { message?: string }).message ?? first.error));
  const value = first.result as Awaited<R> & { __error?: string };
  // Every page function answers with an object. Chrome reports a page function that threw (an invalid selector: `#\\:r9\\:-email`)
  // as a null result, never as an error (E58.25, #1272): a reader of `.group` or `.found` would crash, so it is an error here.
  if (value === null || value === undefined) throw new ActionError(PAGE_SCRIPT_FAILED);
  if (typeof value === 'object' && '__error' in value && value.__error) {
    throw new ActionError(value.__error);
  }
  return value;
}

/** What a page function that threw reads as (E58.25): it threw before it changed the page. */
export const PAGE_SCRIPT_FAILED = 'the page script failed before it changed anything (the selector may not be valid CSS, or the page changed while it ran): nothing was typed or clicked';

/**
 * A selector escaped twice (`#\\:r9\\:-email` for React's `:r9:` ids, E58.25): when it is not valid CSS, or matches nothing, and the
 * once-escaped form matches, that one is used. Self-contained: Chrome serialises it into the page.
 */
export function pageSelector(selector: string) {
  const count = (s: string): number | null => {
    try {
      return document.querySelectorAll(s).length;
    } catch {
      return null;
    }
  };
  const once = selector.replace(/\\\\/g, '\\');
  const here = count(selector);
  if (once === selector || (here !== null && here > 0)) return { selector };
  const there = count(once);
  if (there !== null && (there > 0 || here === null)) return { selector: once };
  if (here === null) return { __error: `${selector} is not a valid CSS selector; nothing was typed` };
  return { selector };
}

/** Run a page function in the page's own JavaScript world (WebAuthn, E47.4): the top frame of the tab only. */
async function inMain<A extends unknown[], R>(tabId: number, func: (...args: A) => R, args: A): Promise<Awaited<R>> {
  let results: chrome.scripting.InjectionResult<Awaited<R>>[];
  try {
    results = (await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: func as unknown as () => R,
      args: args as unknown as [],
    })) as chrome.scripting.InjectionResult<Awaited<R>>[];
  } catch (e) {
    throw new ActionError(`cannot act on this page: ${e instanceof Error ? e.message : String(e)}`);
  }
  const first = results?.[0] as (chrome.scripting.InjectionResult<Awaited<R>> & { error?: unknown }) | undefined;
  if (!first) throw new ActionError('script returned no result');
  if (first.error) throw new ActionError(String((first.error as { message?: string }).message ?? first.error));
  return first.result as Awaited<R>;
}

/**
 * The request an armed tab holds (E47.4), with the tab's origin as Chrome reports it (never the page's word), waiting up to
 * `waitMs`. Null when the page made none.
 */
export async function webauthnPending(tabId: number, waitMs: number): Promise<{ request: Record<string, unknown> | null }> {
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const facts = await inMain(tabId, pageWebauthnPending, []);
    if (facts) {
      const tab = await chrome.tabs.get(tabId);
      return { request: { ...facts, origin: originOf(tab.url) ?? '' } };
    }
    if (Date.now() >= until) return { request: null };
    await new Promise((r) => setTimeout(r, WEBAUTHN_POLL_MS));
  }
}

// ---------------------------------------------------------------------------
// Page functions. These run inside the page via chrome.scripting.executeScript
// and must be self-contained (no closures over module scope).

/**
 * Where a real mouse click on the element a selector names should land (E52.1, #1016): it scrolls the element into view and reads,
 * never acts. The centre first, then a point a quarter in from each corner, the first one where the page's own hit test finds the
 * element (or something inside it, or a label of it). `point: null` with a reason when there is none: the caller clicks by script.
 *
 * E58.14 (#1236): an element the mouse reaches through another box is aimed at through that box. A checkbox or radio styled through its
 * label (the input itself has no size, or sits off screen) is clicked on its label, as a person does; an element with no box of its own (a
 * custom element with `display: contents`) is clicked on the first child that has one. A failure says what was on top (`top`) and how many
 * elements the selector matches (`matches`), so a step tells why the mouse could not be used.
 */
export function pageClickPoint(selector: string, keepScroll = false) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const deep = selector.includes('>>>');
  const hxq = (s: string) => (deep ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { __error: `no element matches ${selector}` };
  let matches = 1;
  if (!deep) {
    try {
      matches = document.querySelectorAll(selector).length;
    } catch {
      matches = 1;
    }
  }
  const disabled = Boolean((el as HTMLButtonElement).disabled) || el.getAttribute('aria-disabled') === 'true';
  // An element of a same-origin frame (E55.1): its box is in the frame's viewport; the point clicked is in the tab's.
  const win = (el.ownerDocument.defaultView ?? window) as Window;
  let ox = 0;
  let oy = 0;
  for (let w: Window | null = win; w && w !== window && w.frameElement; w = w.frameElement.ownerDocument.defaultView) {
    const f = w.frameElement as HTMLElement;
    const fr = f.getBoundingClientRect();
    ox += fr.left + (f.clientLeft || 0);
    oy += fr.top + (f.clientTop || 0);
  }
  // The hit test runs in the element's own tree: a shadow root's, or a frame's document (the tab's for a plain element, as before).
  const root = el.getRootNode() as Document | ShadowRoot;
  const at = (x: number, y: number) => (root !== document && typeof (root as Document).elementFromPoint === 'function' ? (root as Document).elementFromPoint(x, y) : el.ownerDocument.elementFromPoint(x, y));
  const vw = win.innerWidth || el.ownerDocument.documentElement.clientWidth;
  const vh = win.innerHeight || el.ownerDocument.documentElement.clientHeight;
  const sized = (r: DOMRect) => r.width > 0 && r.height > 0;
  const onScreen = (r: DOMRect) => !(r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh);
  // The boxes a real click can reach the element through: its own, then its labels' (a styled checkbox), then, when it has no box of
  // its own, its first child with one.
  const boxes = (): HTMLElement[] => {
    const out: HTMLElement[] = [el];
    const labels = (el as HTMLInputElement).labels;
    if (labels) for (const l of Array.from(labels)) if (!out.includes(l)) out.push(l);
    if (!sized(el.getBoundingClientRect())) {
      const kids = Array.from(el.querySelectorAll('*')) as HTMLElement[];
      const kid = kids.find((k) => sized(k.getBoundingClientRect()));
      if (kid) out.push(kid);
    }
    return out;
  };
  const hits = (hit: Element | null): boolean => {
    if (!hit) return false;
    if (hit === el || el.contains(hit)) return true;
    const label = hit.closest('label') as HTMLLabelElement | null;
    return Boolean(label && (label.control === el || label.contains(el)));
  };
  const clamp = (v: number, max: number) => Math.min(Math.max(Math.round(v), 0), Math.max(max - 1, 0));
  const describe = (n: Element | null): string => {
    if (!n) return '';
    const id = n.id ? `#${n.id}` : '';
    const cls = typeof n.className === 'string' && n.className.trim() ? `.${n.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
    return `${n.tagName.toLowerCase()}${id}${cls}`.slice(0, 80);
  };
  const closedLayer = (el: Element): Element | null => {
    const win = (el.ownerDocument.defaultView ?? window) as Window;
    if (win.getComputedStyle(el).pointerEvents !== 'none') return null;
    let layer: Element | null = null;
    // A form control's own transparency does not count: a styled checkbox or file field is a transparent control over its drawing.
    for (let n: Element | null = /^(input|select|textarea)$/i.test(el.tagName) ? el.parentElement : el; n && n !== el.ownerDocument.body && n !== el.ownerDocument.documentElement; n = n.parentElement) {
      const st = win.getComputedStyle(n);
      const fixed = st.position === 'fixed';
      const r = n.getBoundingClientRect();
      const away = fixed && r.width > 0 && r.height > 0 && (r.bottom <= 0 || r.right <= 0 || r.top >= win.innerHeight || r.left >= win.innerWidth);
      const clear = parseFloat(st.opacity) <= 0.05 && (fixed || st.position === 'absolute' || n.matches('[role=dialog], [role=alertdialog], dialog'));
      if (away || clear) layer = n;
    }
    return layer;
  };
  let why: 'zero_size' | 'offscreen' | 'covered' | 'closed' = 'zero_size';
  let top = '';
  const tried = boxes();
  for (let i = 0; i < tried.length; i += 1) {
    const box = tried[i]!;
    // The element's own box is centred as before; a label or a child only when the element's own box could not be used.
    if (!keepScroll && (i === 0 || !sized(el.getBoundingClientRect()) || !onScreen(el.getBoundingClientRect()))) {
      try {
        box.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
      } catch {
        box.scrollIntoView();
      }
    }
    const r = box.getBoundingClientRect();
    if (!sized(r)) continue;
    if (!onScreen(r)) {
      if (why === 'zero_size') why = 'offscreen';
      continue;
    }
    const candidates = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + r.width / 4, r.top + r.height / 4],
      [r.right - r.width / 4, r.top + r.height / 4],
      [r.left + r.width / 4, r.bottom - r.height / 4],
      [r.right - r.width / 4, r.bottom - r.height / 4],
    ];
    for (const [cx, cy] of candidates) {
      const x = clamp(cx, vw);
      const y = clamp(cy, vh);
      let hit: Element | null = null;
      try {
        hit = at(x, y);
      } catch {
        hit = null;
      }
      if (hits(hit)) return { point: { x: Math.round(x + ox), y: Math.round(y + oy) }, disabled, ...(box !== el ? { via: box.tagName === 'LABEL' ? 'label' : 'child' } : {}) };
      if (!top) top = describe(hit);
    }
    why = 'covered';
  }
  // In a closed dialog, sheet or menu (E61.22) nothing is wrong with what is "on top": the control is not there for a person.
  const layer = why === 'zero_size' ? null : closedLayer(el);
  if (layer) {
    why = 'closed';
    top = describe(layer);
  }
  return { point: null, why, disabled, matches, ...(top ? { top } : {}) };
}

/**
 * What covers an element the mouse cannot reach (E58.9, #1223), and how to get it out of the way: a fixed or sticky banner (an app-install
 * bar, a cookie bar, a chat bubble strip) that spans the page's width and is not taller than 40% of the window. Never a dialog in the
 * middle of the page. Returns `{ close: {x, y} }`, the centre of the banner's own close control (the caller clicks it with a real,
 * trusted click), or `{ scrolled: true }` when there is no close control and the page could be scrolled so the element is clear of the
 * banner, or `{ none: why }`. It never removes or hides anything on the page, and never presses "Accept" or "Open".
 */
export function pageUncover(selector: string) {
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { none: 'missing' };
  const doc = el.ownerDocument;
  const win = (doc.defaultView ?? window) as Window;
  if (win !== window) return { none: 'frame' };
  const vw = win.innerWidth || doc.documentElement.clientWidth;
  const vh = win.innerHeight || doc.documentElement.clientHeight;
  const r = el.getBoundingClientRect();
  const cx = Math.min(Math.max(Math.round(r.left + r.width / 2), 0), Math.max(vw - 1, 0));
  const cy = Math.min(Math.max(Math.round(r.top + r.height / 2), 0), Math.max(vh - 1, 0));
  const hit = doc.elementFromPoint(cx, cy);
  if (!hit || hit === el || el.contains(hit)) return { none: 'not_covered' };
  // The outermost fixed or sticky box that holds what is on top: the banner itself.
  let banner: HTMLElement | null = null;
  for (let n: Element | null = hit; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
    const pos = win.getComputedStyle(n).position;
    if (pos === 'fixed' || pos === 'sticky') banner = n as HTMLElement;
  }
  if (!banner || banner.contains(el)) return { none: 'not_a_banner' };
  const b = banner.getBoundingClientRect();
  if (b.height > vh * 0.4 || b.width < vw * 0.5) return { none: 'not_a_banner' };
  const visible = (n: Element) => {
    const rr = n.getBoundingClientRect();
    const st = win.getComputedStyle(n);
    return rr.width > 0 && rr.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const CLOSE = /^(\u00d7|\u2715|\u2716|\u2573|x|close|dismiss|no,? thanks|not now|maybe later|got it|hide)$/i;
  const NAMED = /\b(close|dismiss)\b/i;
  const controls = Array.from(banner.querySelectorAll('button, [role=button], a, [aria-label], [title]')) as HTMLElement[];
  for (const c of controls) {
    const text = (c.textContent || '').replace(/\s+/g, ' ').trim();
    const name = `${c.getAttribute('aria-label') || ''} ${c.getAttribute('title') || ''}`.trim();
    if (!(CLOSE.test(text) || NAMED.test(name) || NAMED.test(String(c.className || '')))) continue;
    if (!visible(c)) continue;
    const cr = c.getBoundingClientRect();
    const x = Math.round(cr.left + cr.width / 2);
    const y = Math.round(cr.top + cr.height / 2);
    const top = doc.elementFromPoint(x, y);
    if (top && (top === c || c.contains(top))) return { close: { x, y } };
  }
  // No close control: scroll the element clear of the banner (above a bottom bar, below a top bar).
  const before = r.top;
  const dy = b.top >= vh / 2 ? r.bottom - b.top + 8 : -(b.bottom - r.top + 8);
  win.scrollBy({ top: dy, left: 0, behavior: 'instant' as ScrollBehavior });
  const after = el.getBoundingClientRect().top;
  return Math.abs(after - before) >= 1 ? { scrolled: true } : { none: 'cannot_scroll' };
}

/**
 * A dialog or an invisible layer over an element the mouse cannot reach (E59.12, #1319): AT&T's "Heads up" `ngb-modal-window`, open but
 * transparent or still fading, over its remembered-device button. Reads the layer on top of the element's centre and says what it is:
 * - `{ kind: 'fading' }`: it is animating (a running animation or transition, or partly transparent with a transition): wait, look again;
 * - `{ kind: 'ghost', control? }`: nothing on it is visibly painted (opacity 0, no background, no visible text): wait, look again, and if it
 *   stays, press its own dismissal control (`control`, its centre) with a real click;
 * - `{ kind: 'dialog', control? }`: a dialog with visible content (`role=dialog`, `aria-modal`, `ngb-modal-window`, `.modal`, `dialog[open]`):
 *   press its dismissal control with a real click;
 * - `{ kind: 'other' }` or `{ kind: 'none' }`: nothing to do here.
 * The dismissal control is a close control ("×", "Close", "Dismiss", "No thanks", "Not now", "Maybe later", "Skip", "Got it", or an
 * `aria-label` or `title` naming close or dismiss), or, on a notice about staying signed in only, its confirmation ("OK", "Got it",
 * "Continue"...). Never a control whose words commit ("Accept", "Allow", "Pay", "Send"...), never "Cancel", and never a confirmation in a
 * dialog that mentions paying, sending or ordering. Only a control the page's own hit test reaches is offered. It reads, never acts, and
 * never removes or hides anything on the page.
 */
export function pageCover(selector: string) {
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { kind: 'none' };
  const doc = el.ownerDocument;
  const win = (doc.defaultView ?? window) as Window;
  if (win !== window) return { kind: 'none' };
  const vw = win.innerWidth || doc.documentElement.clientWidth;
  const vh = win.innerHeight || doc.documentElement.clientHeight;
  const r = el.getBoundingClientRect();
  const cx = Math.min(Math.max(Math.round(r.left + r.width / 2), 0), Math.max(vw - 1, 0));
  const cy = Math.min(Math.max(Math.round(r.top + r.height / 2), 0), Math.max(vh - 1, 0));
  const hit = doc.elementFromPoint(cx, cy);
  if (!hit || hit === el || el.contains(hit)) return { kind: 'none' };
  const DIALOGS = '[role=dialog], [role=alertdialog], dialog[open], [aria-modal="true"], .modal, ngb-modal-window';
  // The layer on top: the outermost dialog that holds what was hit, else the outermost fixed or absolute box that holds it, else the hit.
  let layer = hit.closest(DIALOGS) as HTMLElement | null;
  if (layer) for (let n = layer.parentElement; n && n !== doc.body; n = n.parentElement) if (n.matches(DIALOGS)) layer = n;
  if (!layer) {
    for (let n: Element | null = hit; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
      const pos = win.getComputedStyle(n).position;
      if (pos === 'fixed' || pos === 'absolute') layer = n as HTMLElement;
    }
  }
  if (!layer) layer = hit as HTMLElement;
  if (layer === doc.body || layer === doc.documentElement || layer.contains(el)) return { kind: 'none' };
  const isDialog = layer.matches(DIALOGS) || Boolean(layer.querySelector(DIALOGS));
  // How opaque an element really is: its own opacity times every ancestor's.
  const opacity = (n: Element | null) => {
    let o = 1;
    for (let m = n; m && m !== doc.documentElement; m = m.parentElement) {
      const v = parseFloat(win.getComputedStyle(m).opacity);
      o *= Number.isFinite(v) ? v : 1;
    }
    return o;
  };
  const shown = (n: Element) => {
    const rr = n.getBoundingClientRect();
    const st = win.getComputedStyle(n);
    return rr.width > 0 && rr.height > 0 && rr.right > 0 && rr.bottom > 0 && rr.left < vw && rr.top < vh && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const painted = (n: Element) => {
    const st = win.getComputedStyle(n);
    const bg = (st.backgroundColor || '').replace(/\s+/g, '');
    const solid = bg !== '' && bg !== 'transparent' && !/^rgba\(.*,0(\.0+)?\)$/.test(bg);
    const image = Boolean(st.backgroundImage) && st.backgroundImage !== 'none';
    const text = Array.from(n.childNodes).some((c) => c.nodeType === 3 && (c.textContent || '').trim() !== '');
    const media = /^(img|svg|video|canvas|input|button|select|textarea)$/i.test(n.tagName);
    return solid || image || text || media;
  };
  // Whether anything of the layer is visibly painted: a box with a background, text or an image, shown and not transparent.
  const parts = [layer, ...(Array.from(layer.querySelectorAll('*')) as HTMLElement[])].slice(0, 400);
  const visible = parts.some((n) => shown(n) && painted(n) && opacity(n) > 0.05);
  // Animating now: a running animation or transition on the layer or inside it, or partly transparent with a transition.
  let animating = false;
  try {
    const anims = (layer as unknown as { getAnimations?: (o?: { subtree: boolean }) => Array<{ playState: string }> }).getAnimations?.({ subtree: true }) ?? [];
    animating = anims.some((a) => a.playState === 'running');
  } catch {
    animating = false;
  }
  const o = opacity(layer);
  const transition = (n: Element) => (win.getComputedStyle(n).transitionDuration || '0s').split(',').some((v) => parseFloat(v) > 0);
  if (!animating && o > 0.05 && o < 0.95 && (transition(layer) || /\bfade\b/.test(String(layer.className || '')))) animating = true;
  // The dismissal control, if the page's hit test reaches it.
  const flat = (t: string | null | undefined) => (t || '').replace(/\s+/g, ' ').trim();
  const CLOSE = /^(×|✕|✖|╳|x|close|dismiss|no,? thanks|not now|maybe later|skip|got it|ok,? got it)[.!]?$/i;
  const NAMED = /\b(close|dismiss)\b/i;
  const CONFIRM = /^(got it|ok|okay|continue|yes|i understand|understood|done)[.!]?$/i;
  const NEVER = /accept|allow|agree|open|install|subscribe|sign ?up|buy|pay|purchase|send|submit|order|transfer|confirm|delete|remove|cancel/i;
  const STAY = /sign(ed)? ?in|log(ged)? ?in|keep me|remember (me|this|my)|stay (signed|logged)|this (device|computer|browser)/i;
  const MONEY = /pay|purchase|buy|order|send|transfer|checkout|delete|charge|\$\s?\d/i;
  const words = flat((layer as HTMLElement).innerText || layer.textContent).slice(0, 600);
  const stayNotice = STAY.test(words) && !MONEY.test(words);
  const reach = (c: HTMLElement) => {
    if (!shown(c) || (c as HTMLButtonElement).disabled) return null;
    const cr = c.getBoundingClientRect();
    const x = Math.min(Math.max(Math.round(cr.left + cr.width / 2), 0), Math.max(vw - 1, 0));
    const y = Math.min(Math.max(Math.round(cr.top + cr.height / 2), 0), Math.max(vh - 1, 0));
    const top = doc.elementFromPoint(x, y);
    return top && (top === c || c.contains(top)) ? { x, y } : null;
  };
  const labelOf = (c: HTMLElement) => flat(c.tagName === 'INPUT' ? (c as HTMLInputElement).value : c.innerText || c.textContent);
  const nameOf = (c: HTMLElement) => flat(`${c.getAttribute('aria-label') || ''} ${c.getAttribute('title') || ''}`);
  const controls = (Array.from(layer.querySelectorAll('button, [role=button], input[type=button], a, [aria-label], [title]')) as HTMLElement[]).filter((c) => !NEVER.test(labelOf(c)) && !NEVER.test(nameOf(c)));
  let control: { x: number; y: number } | null = null;
  let act: 'close' | 'confirm' | undefined;
  // A notice about staying signed in: its confirmation first (the owner wants the sign-in kept), as the sign-in's own handling does.
  if (stayNotice) {
    for (const c of controls) {
      const t = labelOf(c) || nameOf(c);
      if (t.length > 40 || !CONFIRM.test(t)) continue;
      control = reach(c);
      if (control) {
        act = 'confirm';
        break;
      }
    }
  }
  if (!control) {
    for (const c of controls) {
      const t = labelOf(c);
      if (!(CLOSE.test(t) || NAMED.test(nameOf(c)) || (t.length <= 2 && NAMED.test(String(c.className || ''))))) continue;
      control = reach(c);
      if (control) {
        act = 'close';
        break;
      }
    }
  }
  const of = control ? { control, act } : {};
  if (animating) return { kind: 'fading', ...of };
  if (!visible) return { kind: 'ghost', ...of };
  if (isDialog) return { kind: 'dialog', ...of };
  return { kind: 'other' };
}

export function pageClick(selector: string) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { __error: `no element matches ${selector}` };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  el.dispatchEvent(new PointerEvent('pointerdown', opts));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  if (typeof el.focus === 'function') el.focus();
  el.dispatchEvent(new PointerEvent('pointerup', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.click();
  return {};
}

export function pageType(selector: string, text: string, clear: boolean, submit: boolean, expectOrigin: string | null = null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  // The origin guard again, inside the page and in the same synchronous step as the typing (E37.10): nothing can navigate in between.
  if (expectOrigin !== null && location.origin !== expectOrigin) {
    return { __error: 'origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed' };
  }
  const el = hxq(selector) as HTMLElement | null;
  // "nothing was typed" tells the fabric a handoff secret was not used up: it goes back to its handoff (#1178).
  if (!el) return { __error: `no element matches ${selector}; nothing was typed` };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  // The element's own window: an input of a same-origin frame (E55.1) is that frame's HTMLInputElement.
  const w = (el.ownerDocument.defaultView ?? window) as typeof window;
  if (el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement) {
    const proto = el instanceof w.HTMLInputElement ? w.HTMLInputElement.prototype : w.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    // After keys that did not all land (E59.10): what the field held before the typing began, so nothing is typed twice.
    const stash = (globalThis as unknown as Record<string, { el: Element; value: string } | null | undefined>).__hexactraTypeBefore;
    const next = (clear ? '' : stash && stash.el === el ? stash.value : el.value) + text;
    if (setter) setter.call(el, next);
    else el.value = next;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    // A sign-in field (E58.25, #1272): the caller checks what it holds once it settled. Only flags leave the page.
    const hint = `${el.getAttribute('autocomplete') ?? ''} ${el.name} ${el.id}`.toLowerCase();
    const login = text !== '' && el instanceof w.HTMLInputElement && (el.type === 'password' || el.type === 'email' || /user|email|login|member|account|current-password/.test(hint));
    if (login && !submit) return { landed: el.value === next, login: true };
  } else if (el.isContentEditable) {
    if (clear) {
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      const sel = w.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    el.ownerDocument.execCommand('insertText', false, text);
  } else {
    return { __error: `element ${selector} is not editable` };
  }
  if (submit) {
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    const init = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true };
    const proceed = el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    if (proceed && form) {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    }
  }
  return {};
}

/**
 * Get a field ready for trusted typing (E59.10, #1315): the origin guard, the field focused (by script only when the trusted click did not
 * focus it), its content selected for `clear` (a trusted Backspace then empties it) or the caret put at its end. What the field held
 * before is kept in the page (never returned) so a fallback after keys that did not land types nothing twice. Only flags leave the page.
 */
export function pageTypeFocus(selector: string, clear: boolean, expectOrigin: string | null = null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  if (expectOrigin !== null && location.origin !== expectOrigin) {
    return { __error: 'origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed' };
  }
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { __error: `no element matches ${selector}; nothing was typed` };
  const w = (el.ownerDocument.defaultView ?? window) as typeof window;
  const field = el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement;
  if (!field && !el.isContentEditable) return { __error: `element ${selector} is not editable` };
  const deepActive = () => {
    let a: Element | null = document.activeElement;
    for (let i = 0; i < 32 && a; i += 1) {
      if (a.shadowRoot?.activeElement) {
        a = a.shadowRoot.activeElement;
        continue;
      }
      if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
        let d: Document | null = null;
        try {
          d = (a as HTMLIFrameElement).contentDocument;
        } catch {
          d = null;
        }
        if (d?.activeElement && d.activeElement !== d.body) {
          a = d.activeElement;
          continue;
        }
      }
      break;
    }
    return a;
  };
  const current = field ? (el as HTMLInputElement).value : (el.textContent ?? '');
  (globalThis as unknown as Record<string, unknown>).__hexactraTypeBefore = clear ? null : { el, value: current };
  if (deepActive() !== el) {
    try {
      el.focus({ preventScroll: false });
    } catch {
      el.focus();
    }
  }
  let needsEnd = false;
  if (field) {
    const f = el as HTMLInputElement;
    if (clear) {
      try {
        f.select();
      } catch {
        // A field that cannot be selected: the emptying step clears it.
      }
    } else {
      try {
        f.setSelectionRange(f.value.length, f.value.length);
      } catch {
        // `email` and `number` fields have no caret API: a trusted End puts it at the end.
        needsEnd = f.value !== '';
      }
    }
  } else {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    if (!clear) range.collapse(false);
    const sel = w.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
  return { focused: deepActive() === el, filled: clear && current !== '', needsEnd };
}

/** Whether the field has the tab's keyboard focus now (E59.10): checked before every key of a sensitive typing. Only a flag. */
export function pageTypeFocused(selector: string) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector);
  let a: Element | null = document.activeElement;
  for (let i = 0; i < 32 && a; i += 1) {
    if (a.shadowRoot?.activeElement) {
      a = a.shadowRoot.activeElement;
      continue;
    }
    if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
      let d: Document | null = null;
      try {
        d = (a as HTMLIFrameElement).contentDocument;
      } catch {
        d = null;
      }
      if (d?.activeElement && d.activeElement !== d.body) {
        a = d.activeElement;
        continue;
      }
    }
    break;
  }
  return { focused: Boolean(el) && a === el };
}

/**
 * After the trusted Backspace of a `clear` (E59.10): a field that still holds something (a select-all the page refused) is emptied with
 * the setter, the one script write of a trusted typing. The origin guard first.
 */
export function pageTypeEmpty(selector: string, expectOrigin: string | null = null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  if (expectOrigin !== null && location.origin !== expectOrigin) {
    return { __error: 'origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed' };
  }
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { __error: `no element matches ${selector}; nothing was typed` };
  const w = (el.ownerDocument.defaultView ?? window) as typeof window;
  if (el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement) {
    if (el.value === '') return { emptied: 'keys' };
    const proto = el instanceof w.HTMLInputElement ? w.HTMLInputElement.prototype : w.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, '');
    else el.value = '';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    return { emptied: 'setter' };
  }
  if ((el.textContent ?? '') === '') return { emptied: 'keys' };
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  const sel = w.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  el.ownerDocument.execCommand('delete');
  return { emptied: 'setter' };
}

/**
 * What a trusted typing left in the field (E59.10, #1315), compared in the page; only flags leave it, never the value or its length:
 * - `holds`: what was meant, exactly or as the page formatted it (case, spaces and punctuation aside; a password by its length);
 * - `unchanged`: the keys did not land at all (the caller types by script once);
 * - `changed`: the page made it something else (a mask, a formatter, a script that rewrites it);
 * - `gone`: the field is no longer there (the page moved on).
 * `login`: a sign-in field (a username, an email, a password), as `pageType` says.
 */
export function pageTypeLanded(selector: string, text: string, clear: boolean) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { state: 'gone', login: false };
  const w = (el.ownerDocument.defaultView ?? window) as typeof window;
  const stash = (globalThis as unknown as Record<string, { el: Element; value: string } | null | undefined>).__hexactraTypeBefore;
  const before = !clear && stash && stash.el === el ? stash.value : null;
  const norm = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}@]/gu, '');
  const field = el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement;
  const value = field ? (el as HTMLInputElement).value : (el.textContent ?? '');
  const base = clear ? '' : (before ?? '');
  const expected = base + text;
  let holds: boolean;
  if (field) {
    const password = el instanceof w.HTMLInputElement && el.type === 'password';
    holds = value === expected || (norm(expected) !== '' && norm(value) === norm(expected)) || (password && [...value].length === [...expected].length);
  } else {
    holds = text === '' ? value === base : norm(value).includes(norm(text)) || value.includes(text);
  }
  const unchanged = !holds && (value === base || (before !== null && value === before));
  let login = false;
  if (el instanceof w.HTMLInputElement && text !== '') {
    const hint = `${el.getAttribute('autocomplete') ?? ''} ${el.name} ${el.id}`.toLowerCase();
    login = el.type === 'password' || el.type === 'email' || /user|email|login|member|account|current-password/.test(hint);
  }
  return { state: holds ? 'holds' : unchanged ? 'unchanged' : 'changed', login };
}

/**
 * A code field split into boxes, one or a few characters each (E49.1): six
 * `maxlength=1` inputs for an SMS code, for example. A value set by script
 * ignores `maxlength` and never runs the site's per-key auto-advance, so
 * `pageType` would put the whole code into the first box.
 *
 * - `prepare`: find the group of the target (none: `{ group: 0 }`, and the
 *   caller types as before); clear it and focus its first box.
 * - `verify`: whether the boxes now hold `text` (after real keys).
 * - `fill`: fill box by box with a setter and key/input events, then verify.
 * - `at` / `focus`: where the keyboard focus is for character number `at` (E61.21, #1640: the node types the keys): `here` in its box,
 *   `near` in another box of the group or nowhere, `away` on something else. `focus` first gives its box the focus when it is `near`.
 *   Only the length of `text` counts for them and for `prepare`.
 *
 * Self-contained: Chrome serialises this function into the page. The typed
 * text never leaves it: the result has counts and a boolean only.
 */
export function pageCodeBoxes(op: 'prepare' | 'verify' | 'fill' | 'at' | 'focus', selector: string, text: string, expectOrigin: string | null, focusLast: boolean, at = 0) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  if (op !== 'verify' && expectOrigin !== null && location.origin !== expectOrigin) {
    return { __error: 'origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed' };
  }
  const el = hxq(selector);
  const chars = [...text];
  const need = chars.length;
  const find = (): HTMLInputElement[] | null => {
    if (!(el instanceof HTMLInputElement)) return null;
    const ml = el.maxLength;
    // Code boxes only: a few characters each, a short code. A long name in a form of short fields is never split.
    if (!(ml >= 1 && ml <= 4 && need > ml && need <= 12)) return null;
    const shown = (i: HTMLElement) => {
      for (let n: HTMLElement | null = i; n; n = n.parentElement) {
        if (n.hidden) return false;
        const s = getComputedStyle(n);
        if (s.display === 'none' || s.visibility === 'hidden') return false;
      }
      return true;
    };
    const usable = (i: Element): i is HTMLInputElement =>
      i instanceof HTMLInputElement && ['text', 'tel', 'number', 'password'].includes(i.type) && !i.disabled && !i.readOnly && i.maxLength === ml && shown(i);
    let node = el.parentElement;
    for (let depth = 0; node && depth < 6; depth++) {
      const all = Array.from(node.querySelectorAll('input')).filter(usable);
      const at = all.indexOf(el);
      if (at >= 0 && all.length * ml >= need) {
        // Aimed at a middle box: the group starts at its first box.
        const from = (all.length - at) * ml >= need ? at : 0;
        return all.slice(from, from + Math.ceil(need / ml));
      }
      if (node.tagName === 'FORM') break;
      node = node.parentElement;
    }
    return null;
  };
  const setValue = (i: HTMLInputElement, v: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (set) set.call(i, v);
    else i.value = v;
  };
  const group = find();
  if (op === 'prepare') {
    if (!group) return { group: 0 };
    group[0].scrollIntoView({ block: 'center' });
    for (const b of group) {
      if (b.value === '') continue;
      setValue(b, '');
      b.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    }
    group[0].focus();
    return { group: group.length };
  }
  // The page moved on (a site that submits on the last digit): nothing to check.
  if (!group) return { gone: true };
  if (op === 'at' || op === 'focus') {
    const box = group[Math.floor(at / group[0].maxLength)];
    if (!box) return { gone: true };
    const where = () => {
      // Each box is asked in its own tree: a shadow root names its focused element only while the page's focus is inside it.
      const has = (i: HTMLInputElement) => (i.getRootNode() as Document | ShadowRoot).activeElement === i;
      if (has(box)) return 'here';
      const a = document.activeElement;
      return !a || a === document.body || a === document.documentElement || group.some(has) ? 'near' : 'away';
    };
    if (op === 'focus' && where() === 'near') box.focus();
    return { where: where() };
  }
  let method: 'keys' | 'boxes' = 'keys';
  if (op === 'fill') {
    method = 'boxes';
    const ml = group[0].maxLength;
    group.forEach((b, k) => {
      const part = chars.slice(k * ml, (k + 1) * ml).join('');
      const key = { key: part.charAt(0), bubbles: true, cancelable: true };
      b.focus();
      b.dispatchEvent(new KeyboardEvent('keydown', key));
      setValue(b, part);
      b.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: part }));
      b.dispatchEvent(new KeyboardEvent('keyup', key));
      b.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  const held = group.map((b) => b.value).join('');
  if (focusLast) group[group.length - 1].focus();
  return { boxes: group.length, filled: Math.min([...held].length, need), matched: held === text, method };
}

/**
 * Focus what a key press goes to (E52.12, #1030): the element a selector names, or the focused element. It dispatches nothing: the
 * key itself is a trusted CDP key event. The errors are `pagePress`'s.
 */
/**
 * Submit the form a field is in (E52.13, #1046): `requestSubmit()` fires the form's own submit, which does not depend on the keyboard
 * focus of the window. Outside a form (a message composer) it submits nothing and the caller sends a real Enter. The origin is checked
 * in the page first, as `pageType` does.
 */
export function pageSubmitForm(selector: string, expectOrigin: string | null = null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  if (expectOrigin !== null && location.origin !== expectOrigin) {
    return { __error: 'origin_mismatch: the tab is no longer on the page the value was released for; nothing was submitted' };
  }
  const el = hxq(selector) as HTMLElement | null;
  if (!el) return { __error: `no element matches ${selector}` };
  const form = ((el as HTMLInputElement).form ?? el.closest('form')) as HTMLFormElement | null;
  if (!form) return { submitted: false };
  if (typeof form.requestSubmit === 'function') form.requestSubmit();
  else form.submit();
  return { submitted: true };
}

export function pageFocusFor(selector: string | null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const target = (selector ? hxq(selector) : document.activeElement) as HTMLElement | null;
  if (!target) return { __error: selector ? `no element matches ${selector}` : 'no focused element' };
  if (selector && typeof target.focus === 'function') target.focus();
  return { ok: true };
}

export function pagePress(key: string, selector: string | null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const target = (selector ? hxq(selector) : document.activeElement) as HTMLElement | null;
  if (!target) return { __error: selector ? `no element matches ${selector}` : 'no focused element' };
  if (selector) target.focus();
  const init = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true };
  const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  if (proceed && key === 'Enter') {
    const form = (target as HTMLInputElement).form ?? target.closest('form');
    if (form) {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    } else if (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement) {
      target.click();
    }
  }
  return {};
}

export function pageScroll(dx: number, dy: number, selector: string | null) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  if (selector) {
    const el = hxq(selector);
    if (!el) return { __error: `no element matches ${selector}` };
    el.scrollIntoView({ block: 'center' });
  } else {
    window.scrollBy(dx, dy);
  }
  return { x: window.scrollX, y: window.scrollY };
}

/**
 * The text of the page, or of one element, as a person can read it. `closedLayer` (the same function in `pageElements` and
 * `pageClickPoint`: Chrome serialises each into the page) finds the dialog, sheet or menu that is closed but still laid out (E61.22): a
 * fixed, absolute or dialog box that is transparent and ignores the mouse, or a fixed one wholly outside the window that ignores it.
 * Content of the page's own flow that fades in on scroll is not one, so a long page is still read whole.
 */
export function pageText(selector: string | null, maxChars: number) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = (selector ? hxq(selector) : document.body) as HTMLElement | null;
  if (!el) return { __error: selector ? `no element matches ${selector}` : 'page has no body' };
  let raw = el.innerText ?? el.textContent ?? '';
  const closedLayer = (el: Element): Element | null => {
    const win = (el.ownerDocument.defaultView ?? window) as Window;
    if (win.getComputedStyle(el).pointerEvents !== 'none') return null;
    let layer: Element | null = null;
    // A form control's own transparency does not count: a styled checkbox or file field is a transparent control over its drawing.
    for (let n: Element | null = /^(input|select|textarea)$/i.test(el.tagName) ? el.parentElement : el; n && n !== el.ownerDocument.body && n !== el.ownerDocument.documentElement; n = n.parentElement) {
      const st = win.getComputedStyle(n);
      const fixed = st.position === 'fixed';
      const r = n.getBoundingClientRect();
      const away = fixed && r.width > 0 && r.height > 0 && (r.bottom <= 0 || r.right <= 0 || r.top >= win.innerHeight || r.left >= win.innerWidth);
      const clear = parseFloat(st.opacity) <= 0.05 && (fixed || st.position === 'absolute' || n.matches('[role=dialog], [role=alertdialog], dialog'));
      if (away || clear) layer = n;
    }
    return layer;
  };
  // `innerText` reads transparent text too: what a closed layer says is taken out, as whole lines, without touching the page. A line the
  // page also shows elsewhere stays once. Bounded, so a page with a huge hidden tree costs no more than before.
  const walker = (el.ownerDocument ?? document).createTreeWalker(el, 1);
  let node = walker.nextNode() as HTMLElement | null;
  for (let seen = 0; node && seen < 20_000; seen += 1) {
    const st = getComputedStyle(node);
    const closed = st.display !== 'none' && st.pointerEvents === 'none' && closedLayer(node) === node;
    if (closed) {
      const words = (node.innerText ?? '').trim();
      for (let at = words ? raw.indexOf(words) : -1; at >= 0; at = raw.indexOf(words, at + 1)) {
        const end = at + words.length;
        if ((at > 0 && !/[\n\t]/.test(raw[at - 1]!)) || (end < raw.length && !/[\n\t]/.test(raw[end]!))) continue;
        raw = raw.slice(0, at) + raw.slice(end);
        break;
      }
    }
    // Past a closed layer or a subtree that is not displayed: the next node that is not inside it.
    if (closed || st.display === 'none') {
      let next = walker.nextSibling();
      while (!next && walker.parentNode()) next = walker.nextSibling();
      node = next as HTMLElement | null;
    } else node = walker.nextNode() as HTMLElement | null;
  }
  const text = raw.replace(/\n{3,}/g, '\n\n');
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars, url: location.href, title: document.title };
}

export function pageHistoryGo(delta: number) {
  if (history.length <= 1) return { __error: 'no history entry to go to' };
  history.go(delta);
  return {};
}

export function pageExists(selector: string) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  return { found: hxq(selector) !== null };
}

export function pageElements(max: number) {
  const query =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], ' +
    '[role=checkbox], [role=tab], [role=menuitem], [role=option], [contenteditable=""], [contenteditable=true]';
  const esc = (s: string) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const unique = (sel: string) => {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  const selectorFor = (el: Element): string => {
    if (el.id && unique(`#${esc(el.id)}`)) return `#${esc(el.id)}`;
    for (const attr of ['data-testid', 'data-test', 'name', 'aria-label']) {
      const v = el.getAttribute(attr);
      if (v) {
        const s = `${el.tagName.toLowerCase()}[${attr}="${v.replace(/"/g, '\\"')}"]`;
        if (unique(s)) return s;
      }
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.documentElement) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && unique(`#${esc(cur.id)}`)) {
        parts.unshift(`#${esc(cur.id)}`);
        break;
      }
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const closedLayer = (el: Element): Element | null => {
    const win = (el.ownerDocument.defaultView ?? window) as Window;
    if (win.getComputedStyle(el).pointerEvents !== 'none') return null;
    let layer: Element | null = null;
    // A form control's own transparency does not count: a styled checkbox or file field is a transparent control over its drawing.
    for (let n: Element | null = /^(input|select|textarea)$/i.test(el.tagName) ? el.parentElement : el; n && n !== el.ownerDocument.body && n !== el.ownerDocument.documentElement; n = n.parentElement) {
      const st = win.getComputedStyle(n);
      const fixed = st.position === 'fixed';
      const r = n.getBoundingClientRect();
      const away = fixed && r.width > 0 && r.height > 0 && (r.bottom <= 0 || r.right <= 0 || r.top >= win.innerHeight || r.left >= win.innerWidth);
      const clear = parseFloat(st.opacity) <= 0.05 && (fixed || st.position === 'absolute' || n.matches('[role=dialog], [role=alertdialog], dialog'));
      if (away || clear) layer = n;
    }
    return layer;
  };
  const out: Record<string, unknown>[] = [];
  for (const el of Array.from(document.querySelectorAll(query))) {
    if (out.length >= max) break;
    const h = el as HTMLElement;
    const r = h.getBoundingClientRect();
    const style = getComputedStyle(h);
    if (r.width === 0 || r.height === 0 || style.visibility === 'hidden' || style.display === 'none') continue;
    // A control of a closed dialog, sheet or menu (E61.22): a person neither sees it nor can press it.
    if (closedLayer(h)) continue;
    const label =
      h.getAttribute('aria-label') ||
      (h as HTMLInputElement).placeholder ||
      (h.innerText || '').trim() ||
      (h as HTMLInputElement).value ||
      h.getAttribute('title') ||
      '';
    out.push({
      selector: selectorFor(h),
      tag: h.tagName.toLowerCase(),
      type: h.getAttribute('type') ?? undefined,
      role: h.getAttribute('role') ?? undefined,
      text: label.replace(/\s+/g, ' ').slice(0, 100),
      href: h instanceof HTMLAnchorElement ? h.href : undefined,
      in_viewport: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
    });
  }
  return { elements: out, url: location.href, title: document.title };
}

/** The overlay's element id. */
export const MARKS_ID = '__hexactra_marks__';

/**
 * Box and number the interactive elements in the viewport, for a model that
 * looks at the screenshot; returns them with selectors and CSS-pixel boxes.
 */
export function pageMarks(max: number, overlayId: string, hideValues = false) {
  document.getElementById(overlayId)?.remove();
  const query =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, label, [role=button], [role=link], ' +
    '[role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=combobox], ' +
    '[role=slider], [role=textbox], [onclick], [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable=true], canvas, iframe';
  const esc = (s: string) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const unique = (sel: string) => {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  const selectorFor = (el: Element): string => {
    if (el.id && unique(`#${esc(el.id)}`)) return `#${esc(el.id)}`;
    for (const attr of ['data-testid', 'data-test', 'name', 'aria-label']) {
      const v = el.getAttribute(attr);
      if (v) {
        const s = `${el.tagName.toLowerCase()}[${attr}="${v.replace(/"/g, '\\"')}"]`;
        if (unique(s)) return s;
      }
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.documentElement) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && unique(`#${esc(cur.id)}`)) {
        parts.unshift(`#${esc(cur.id)}`);
        break;
      }
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const candidates = new Set<Element>(Array.from(document.querySelectorAll(query)));
  // Custom widgets: anything drawn with a pointer cursor.
  for (const el of Array.from(document.querySelectorAll('div, span, li, img, svg, td'))) {
    if (candidates.size > max * 4) break;
    if (getComputedStyle(el).cursor === 'pointer' && !(el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer')) candidates.add(el);
  }
  const overlay = document.createElement('div');
  overlay.id = overlayId;
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const palette = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080', '#9a6324', '#800000'];
  const marks: Record<string, unknown>[] = [];
  for (const el of candidates) {
    if (marks.length >= max) break;
    const h = el as HTMLElement;
    const r = h.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
    const style = getComputedStyle(h);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    // Skip elements covered by something else at their center.
    const cx = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
    const cy = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
    const top = document.elementFromPoint(cx, cy);
    if (top && top !== h && !h.contains(top) && !top.contains(h)) continue;
    const n = marks.length + 1;
    const color = palette[n % palette.length];
    const box = document.createElement('div');
    box.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:2px solid ${color};box-sizing:border-box;`;
    const tag = document.createElement('div');
    tag.textContent = String(n);
    tag.style.cssText = `position:absolute;left:-2px;top:-2px;transform:translateY(${r.top < 16 ? 0 : -100}%);background:${color};color:#fff;font:bold 11px/14px monospace;padding:0 3px;`;
    box.appendChild(tag);
    overlay.appendChild(box);
    const label =
      h.getAttribute('aria-label') ||
      (h as HTMLInputElement).placeholder ||
      (h.innerText || '').trim() ||
      (hideValues ? '' : (h as HTMLInputElement).value) ||
      h.getAttribute('title') ||
      h.getAttribute('alt') ||
      '';
    marks.push({
      n,
      selector: selectorFor(h),
      tag: h.tagName.toLowerCase(),
      role: h.getAttribute('role') ?? undefined,
      text: label.replace(/\s+/g, ' ').slice(0, 80),
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
  }
  document.documentElement.appendChild(overlay);
  return { marks, ...pageViewportInfo() };

  function pageViewportInfo() {
    return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio || 1, url: location.href, title: document.title };
  }
}

/**
 * The deep-selector resolver (E55.1), put in a frame's extension world before a page function that takes a deep selector runs.
 * `host >>> inner`: each `>>>` enters the open shadow root, or the same-origin frame document, of the element before it.
 * A closed shadow root or a cross-origin frame does not resolve (null). Self-contained: Chrome serialises it into the page.
 */
export function installDeepQuery() {
  (globalThis as unknown as Record<string, unknown>).__hexactraDeep = (sel: string): Element | null => {
    const parts = sel.split('>>>').map((part) => part.trim());
    let scope: Document | ShadowRoot = document;
    for (let i = 0; i < parts.length; i++) {
      let el: Element | null;
      try {
        el = scope.querySelector(parts[i]!);
      } catch {
        return null;
      }
      if (!el || i === parts.length - 1) return el;
      if (el.shadowRoot) {
        scope = el.shadowRoot;
        continue;
      }
      if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return null;
      let doc: Document | null = null;
      try {
        doc = (el as HTMLIFrameElement).contentDocument;
      } catch {
        doc = null;
      }
      if (!doc) return null;
      scope = doc;
    }
    return null;
  };
  return { ok: true };
}

/**
 * The marks of the inspector mode (`context.elements: 'inspector'`, E55.1): as `pageMarks`, and also the elements inside open shadow
 * roots and same-origin frames, with deep selectors (`host >>> inner`) and boxes in the tab's viewport. A cross-origin frame is one
 * mark with its `frame` origin: it is clicked by position. The basic mode never runs this function, so its marks are unchanged.
 * Self-contained: Chrome serialises it into the page.
 */
export function pageInspectorMarks(max: number, overlayId: string, hideValues = false, at: { x: number; y: number } | null = null) {
  if (!at) document.getElementById(overlayId)?.remove();
  const query =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, label, [role=button], [role=link], ' +
    '[role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=combobox], ' +
    '[role=slider], [role=textbox], [onclick], [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable=true], canvas, iframe, frame';
  const esc = (s: string) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  type Scope = { root: Document | ShadowRoot; ox: number; oy: number; prefix: string; host: Element | null; shadow: boolean; clip: DOMRect | null };
  const unique = (root: Document | ShadowRoot, sel: string) => {
    try {
      return root.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  const selectorIn = (root: Document | ShadowRoot, el: Element): string => {
    if (el.id && unique(root, `#${esc(el.id)}`)) return `#${esc(el.id)}`;
    // Next to a masked picture (E55.2), an aria-label never becomes part of a selector: the model reads selectors too.
    for (const attr of hideValues ? ['data-testid', 'data-test', 'name'] : ['data-testid', 'data-test', 'name', 'aria-label']) {
      const v = el.getAttribute(attr);
      if (v) {
        const s = `${el.tagName.toLowerCase()}[${attr}="${v.replace(/"/g, '\\"')}"]`;
        if (unique(root, s)) return s;
      }
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== (root as Document).documentElement) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && unique(root, `#${esc(cur.id)}`)) {
        parts.unshift(`#${esc(cur.id)}`);
        break;
      }
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      } else if (root !== document && !(root as Document).documentElement) {
        // The top of a shadow tree: its children are the root's.
        const same = Array.from((root as ShadowRoot).children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const originOf = (frame: Element) => {
    try {
      return new URL((frame as HTMLIFrameElement).src || 'about:blank', location.href).origin;
    } catch {
      return 'unknown';
    }
  };
  // E55.2: what a person (and a screen reader) reads from an element. The accessible name, in the order Chrome computes it, roughly:
  // aria-labelledby, aria-label, a label of the field, alt and title, an inner image's alt or icon's title, the visible text, a
  // placeholder. With `hideValues` (a masked picture), a field's value never becomes its name.
  const clean = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
  const textOf = (el: Element) => clean((el as HTMLElement).innerText ?? el.textContent);
  const rootOf = (el: Element) => el.getRootNode() as Document | ShadowRoot;
  const byId = (root: Document | ShadowRoot, id: string) => (typeof (root as Document).getElementById === 'function' ? (root as Document).getElementById(id) : root.querySelector(`#${esc(id)}`));
  const nameOf = (el: Element): { name: string; from: string } => {
    const ids = clean(el.getAttribute('aria-labelledby'));
    if (ids) {
      const t = clean(ids.split(' ').map((id) => { const r = byId(rootOf(el), id); return r ? textOf(r) : ''; }).join(' '));
      if (t) return { name: t, from: 'labelledby' };
    }
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return { name: aria, from: 'aria-label' };
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      const labels = (el as HTMLInputElement).labels;
      const lt = labels && labels.length ? clean(Array.from(labels).map((l) => textOf(l)).join(' ')) : '';
      if (lt) return { name: lt, from: 'label' };
      const id = el.id ? rootOf(el).querySelector(`label[for="${el.id.replace(/"/g, '\\"')}"]`) : null;
      if (id && textOf(id)) return { name: textOf(id), from: 'label' };
      const wrap = el.closest('label');
      if (wrap && textOf(wrap)) return { name: textOf(wrap), from: 'label' };
      const t = (el as HTMLInputElement).type;
      if (tag === 'INPUT' && (t === 'submit' || t === 'button' || t === 'reset') && (el as HTMLInputElement).value) return { name: clean((el as HTMLInputElement).value), from: 'value' };
    }
    const alt = clean(el.getAttribute('alt'));
    if (alt) return { name: alt, from: 'alt' };
    if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') {
      const t = textOf(el);
      if (t) return { name: t, from: 'text' };
      const inner = el.querySelector('img[alt], [aria-label], svg title, title');
      const it = inner ? clean(inner.getAttribute('alt') || inner.getAttribute('aria-label') || inner.textContent) : '';
      if (it) return { name: it, from: 'icon' };
    }
    const title = clean(el.getAttribute('title'));
    if (title) return { name: title, from: 'title' };
    const ph = clean((el as HTMLInputElement).placeholder);
    if (ph) return { name: ph, from: 'placeholder' };
    return { name: '', from: '' };
  };
  const implicitRole = (el: Element): string | undefined => {
    const tag = el.tagName;
    const t = ((el as HTMLInputElement).type || '').toLowerCase();
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : undefined;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'IFRAME' || tag === 'FRAME') return 'frame';
    if (tag === 'IMG') return 'img';
    if (tag === 'INPUT') return ({ checkbox: 'checkbox', radio: 'radio', range: 'slider', button: 'button', submit: 'button', reset: 'button', image: 'button', search: 'searchbox' } as Record<string, string>)[t] ?? 'textbox';
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return undefined;
  };
  const stateOf = (el: Element): string[] => {
    const st: string[] = [];
    const a = (k: string) => el.getAttribute(k);
    if ((el as HTMLInputElement).checked === true || a('aria-checked') === 'true' || a('aria-pressed') === 'true') st.push('checked');
    if (a('aria-selected') === 'true') st.push('selected');
    if (a('aria-expanded') === 'true') st.push('expanded');
    else if (a('aria-expanded') === 'false') st.push('collapsed');
    if ((el as HTMLButtonElement).disabled === true || a('aria-disabled') === 'true') st.push('disabled');
    if ((el as HTMLInputElement).required === true || a('aria-required') === 'true') st.push('required');
    if (rootOf(el).activeElement === el) st.push('focused');
    return st;
  };
  // E55.3: what is at a point, described with the same names, roles and states as a mark. Nothing is drawn or tagged here except an
  // unnamed element (`data-hexactra-mark="0"`, for Chrome's accessibility tree, removed by `pageClearInspectorMarks`).
  if (at) {
    let root: Document | ShadowRoot = document;
    let x = at.x;
    let y = at.y;
    let ox = 0;
    let oy = 0;
    let prefix = '';
    let shadow = false;
    let frame: string | undefined;
    let hit: Element | null = document.elementFromPoint(x, y);
    for (let guard = 0; hit && guard < 20; guard++) {
      const sr: ShadowRoot | null = hit.shadowRoot;
      const inner = sr && typeof (sr as unknown as Document).elementFromPoint === 'function' ? (sr as unknown as Document).elementFromPoint(x, y) : null;
      if (sr && inner && inner !== hit) {
        prefix += `${selectorIn(root, hit)} >>> `;
        root = sr;
        hit = inner;
        shadow = true;
        continue;
      }
      if (hit.tagName === 'IFRAME' || hit.tagName === 'FRAME') {
        let doc: Document | null = null;
        try {
          doc = (hit as HTMLIFrameElement).contentDocument;
        } catch {
          doc = null;
        }
        if (!doc || !doc.documentElement) {
          frame = originOf(hit);
          break;
        }
        const fr = hit.getBoundingClientRect();
        const dx = fr.left + ((hit as HTMLElement).clientLeft || 0);
        const dy = fr.top + ((hit as HTMLElement).clientTop || 0);
        prefix += `${selectorIn(root, hit)} >>> `;
        x -= dx;
        y -= dy;
        ox += dx;
        oy += dy;
        root = doc;
        frame = 'same';
        const next = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null;
        if (!next) break;
        hit = next;
        continue;
      }
      break;
    }
    if (!hit) return { found: false };
    const crossOrigin = frame !== undefined && frame !== 'same';
    // The nearest interactive element (a button around an icon), in its own tree.
    const target = crossOrigin ? hit : ((hit.closest(query) as Element | null) ?? hit);
    const r = target.getBoundingClientRect();
    const named = nameOf(target);
    const kind = target.tagName === 'INPUT' ? ((target as HTMLInputElement).type || 'text').toLowerCase() : undefined;
    const placeholder = clean((target as HTMLInputElement).placeholder || target.getAttribute('aria-placeholder')).slice(0, 80);
    const state = stateOf(target);
    const style = (target.ownerDocument.defaultView ?? window).getComputedStyle(target);
    const clickable = target.matches(query) || style.cursor === 'pointer';
    if (!named.name && !crossOrigin) target.setAttribute('data-hexactra-mark', '0');
    return {
      found: true,
      tag: target.tagName.toLowerCase(),
      role: target.getAttribute('role') ?? implicitRole(target),
      ...(named.name ? { name: named.name.slice(0, 120) } : {}),
      ...(kind ? { type: kind } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(state.length ? { state } : {}),
      selector: `${prefix}${selectorIn(root, target)}`,
      ...(shadow ? { shadow: true } : {}),
      ...(frame ? { frame } : {}),
      box: { x: Math.round(r.left + ox), y: Math.round(r.top + oy), w: Math.round(r.width), h: Math.round(r.height) },
      clickable,
      text: textOf(target).slice(0, 200),
      url: location.href,
    };
  }
  // Every tree to look in: the page, each open shadow root, each same-origin frame (and theirs). Bounded on very large pages.
  const scopes: Scope[] = [{ root: document, ox: 0, oy: 0, prefix: '', host: null, shadow: false, clip: null }];
  let walked = 0;
  for (let i = 0; i < scopes.length && scopes.length < 200; i++) {
    const sc = scopes[i]!;
    for (const el of Array.from(sc.root.querySelectorAll('*'))) {
      if (++walked > 30_000) break;
      const outer = sc.host ?? el;
      if (el.shadowRoot) scopes.push({ root: el.shadowRoot, ox: sc.ox, oy: sc.oy, prefix: `${sc.prefix}${selectorIn(sc.root, el)} >>> `, host: outer, shadow: true, clip: sc.clip });
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let doc: Document | null = null;
        try {
          doc = (el as HTMLIFrameElement).contentDocument;
        } catch {
          doc = null;
        }
        if (doc && doc.documentElement) {
          const fr = el.getBoundingClientRect();
          const f = el as HTMLElement;
          const box = new DOMRect(fr.left + sc.ox, fr.top + sc.oy, fr.width, fr.height);
          scopes.push({ root: doc, ox: box.left + (f.clientLeft || 0), oy: box.top + (f.clientTop || 0), prefix: `${sc.prefix}${selectorIn(sc.root, el)} >>> `, host: outer, shadow: false, clip: box });
        }
      }
    }
  }
  type Cand = { el: Element; sc: Scope; crossFrame: string | null };
  const cands: Cand[] = [];
  const seen = new Set<Element>();
  const add = (el: Element, sc: Scope, crossFrame: string | null = null) => {
    if (seen.has(el)) return;
    seen.add(el);
    cands.push({ el, sc, crossFrame });
  };
  for (const sc of scopes) {
    for (const el of Array.from(sc.root.querySelectorAll(query))) {
      const isFrame = el.tagName === 'IFRAME' || el.tagName === 'FRAME';
      if (isFrame) {
        // A same-origin frame's own elements are marked instead of the frame.
        let doc: Document | null = null;
        try {
          doc = (el as HTMLIFrameElement).contentDocument;
        } catch {
          doc = null;
        }
        if (doc && doc.documentElement) continue;
        add(el, sc, originOf(el));
        continue;
      }
      add(el, sc);
    }
    // Custom widgets: anything drawn with a pointer cursor.
    const styleOf = (el: Element) => (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
    for (const el of Array.from(sc.root.querySelectorAll('div, span, li, img, svg, td'))) {
      if (cands.length > max * 4) break;
      if (styleOf(el).cursor === 'pointer' && !(el.parentElement && styleOf(el.parentElement).cursor === 'pointer')) add(el, sc);
    }
  }
  const overlay = document.createElement('div');
  overlay.id = overlayId;
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const palette = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080', '#9a6324', '#800000'];
  const marks: Record<string, unknown>[] = [];
  let capped = false;
  let unnamed = 0;
  for (const { el, sc, crossFrame } of cands) {
    if (marks.length >= max) {
      capped = true;
      break;
    }
    const h = el as HTMLElement;
    const lr = h.getBoundingClientRect();
    const r = new DOMRect(lr.left + sc.ox, lr.top + sc.oy, lr.width, lr.height);
    if (r.width < 4 || r.height < 4) continue;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
    const style = (h.ownerDocument.defaultView ?? window).getComputedStyle(h);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    // Inside a frame: its centre must be in the frame's visible box.
    const gx = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
    const gy = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
    if (sc.clip && (gx < sc.clip.left || gx > sc.clip.right || gy < sc.clip.top || gy > sc.clip.bottom)) continue;
    // Skip elements covered by something else at their centre: in the tab (the outermost host or frame), then in its own tree.
    const outer = sc.host ?? h;
    const top = document.elementFromPoint(gx, gy);
    if (top && top !== outer && !outer.contains(top) && !top.contains(outer)) continue;
    if (sc.root !== document) {
      const lx = gx - sc.ox;
      const ly = gy - sc.oy;
      const own = typeof (sc.root as Document).elementFromPoint === 'function' ? (sc.root as Document).elementFromPoint(lx, ly) : null;
      if (own && own !== h && !h.contains(own) && !own.contains(h)) continue;
    }
    const n = marks.length + 1;
    const color = palette[n % palette.length];
    const box = document.createElement('div');
    box.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:2px solid ${color};box-sizing:border-box;`;
    const tag = document.createElement('div');
    tag.textContent = String(n);
    tag.style.cssText = `position:absolute;left:-2px;top:-2px;transform:translateY(${r.top < 16 ? 0 : -100}%);background:${color};color:#fff;font:bold 11px/14px monospace;padding:0 3px;`;
    box.appendChild(tag);
    overlay.appendChild(box);
    const label =
      h.getAttribute('aria-label') ||
      (h as HTMLInputElement).placeholder ||
      (h.innerText || '').trim() ||
      (hideValues ? '' : (h as HTMLInputElement).value) ||
      h.getAttribute('title') ||
      h.getAttribute('alt') ||
      '';
    const named = nameOf(h);
    const kind = h.tagName === 'INPUT' ? ((h as HTMLInputElement).type || 'text').toLowerCase() : undefined;
    const placeholder = clean((h as HTMLInputElement).placeholder || h.getAttribute('aria-placeholder')).slice(0, 80);
    const state = stateOf(h);
    // An unnamed mark is tagged for Chrome's accessibility tree (screenshot(), with the debugger); the tag goes with the marks.
    if (!named.name) {
      unnamed += 1;
      h.setAttribute('data-hexactra-mark', String(n));
    }
    marks.push({
      n,
      selector: `${sc.prefix}${selectorIn(sc.root, h)}`,
      tag: h.tagName.toLowerCase(),
      role: h.getAttribute('role') ?? implicitRole(h),
      text: label.replace(/\s+/g, ' ').slice(0, 80),
      ...(named.name ? { name: named.name.slice(0, 120) } : {}),
      ...(kind ? { type: kind } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(state.length ? { state } : {}),
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
      ...(sc.shadow ? { shadow: true } : {}),
      ...(crossFrame ? { frame: crossFrame } : sc.clip ? { frame: 'same' } : {}),
    });
  }
  document.documentElement.appendChild(overlay);
  return {
    marks,
    coverage: { marks: marks.length, capped, unnamed, shadowRoots: scopes.filter((x) => x.shadow).length, frames: scopes.filter((x) => !x.shadow && x.root !== document).length, crossFrames: cands.filter((c) => c.crossFrame).length },
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio || 1,
    url: location.href,
    title: document.title,
  };
}

/** Removes the inspector marks (E55.2): the overlay, and the tags `data-hexactra-mark` in the page, its shadow roots and its frames. */
export function pageClearInspectorMarks(overlayId: string) {
  document.getElementById(overlayId)?.remove();
  const seen = new Set<Node>();
  const walk = (root: Document | ShadowRoot) => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el.hasAttribute('data-hexactra-mark')) el.removeAttribute('data-hexactra-mark');
      if (el.shadowRoot && !seen.has(el.shadowRoot)) {
        seen.add(el.shadowRoot);
        walk(el.shadowRoot);
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let doc: Document | null = null;
        try {
          doc = (el as HTMLIFrameElement).contentDocument;
        } catch {
          doc = null;
        }
        if (doc && !seen.has(doc)) {
          seen.add(doc);
          walk(doc);
        }
      }
    }
  };
  walk(document);
  return {};
}

export function pageClearMarks(overlayId: string) {
  document.getElementById(overlayId)?.remove();
  return {};
}

export function pageViewport() {
  return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio || 1, url: location.href, title: document.title };
}

/** Scale a device-pixel JPEG to CSS pixels, so image coordinates are click_at coordinates. */
async function toCssPixels(base64: string, width: number, height: number, dpr: number): Promise<string> {
  if (dpr === 1 || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return base64;
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(bin);
  } catch {
    return base64;
  }
}

/** Run a recorder operation (#755), mapping its failure to an ActionError. */
async function viaRecorder<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new ActionError(e instanceof Error ? e.message : String(e));
  }
}

/** Run a CDP operation, mapping its failure to an ActionError. */
async function viaCdp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new ActionError(e instanceof Error ? e.message : String(e));
  }
}

/** Run an upload step: a typed failure keeps its `CODE: sentence`; anything else is an ordinary action error. */
async function viaUpload<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UploadError) throw new ActionError(e.message);
    throw new ActionError(e instanceof Error ? e.message : String(e));
  }
}

/** Whether the extension may read file URLs ("Allow access to file URLs"): asked for every upload, never assumed (E57.15). */
async function fileAccess(): Promise<boolean> {
  try {
    return await chrome.extension.isAllowedFileSchemeAccess();
  } catch {
    return false;
  }
}

/** Where a trusted click on an upload's target lands: the point itself, or the point `click` would use for the selector. */
async function uploadClickPoint(tabId: number, target: UploadTarget): Promise<{ x: number; y: number } | null> {
  if ('selector' in target) {
    try {
      return ((await inPage(tabId, pageClickPoint, [target.selector])) as { point?: { x: number; y: number } | null }).point ?? null;
    } catch {
      return null;
    }
  }
  return { x: target.x, y: target.y };
}

/** How long a sign-in field is left to settle before what it holds is checked (E58.25): a site's own script may rewrite it. */
export const TYPE_SETTLE_MS = 150;

/** The pause before each key of a trusted typing (E59.10, #1315): a person's pace, a fixed range, no setting. */
export const KEY_PAUSE_MS: readonly [number, number] = [25, 75];
/** Longer text (a message, a note) is typed without the pause, so a long typing stays inside its action's time. */
export const KEY_PAUSE_MAX_CHARS = 64;

/** A sensitive typing whose field lost the focus part-way (E59.10): the rest is not typed, so no key goes to another field. */
export const FIELD_LOST_FOCUS = 'the field lost the keyboard focus while it was typed: the rest was not typed and nothing was submitted';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Type into a field with real, trusted input, as a person does (E59.10, #1315): a trusted click on the field (its hit-test point, E52.1),
 * a trusted select-all and Backspace for `clear`, then one trusted key event per character (`cdp.typeText`) with a small pause between
 * keys. A site's bot sensor sees keystrokes, not a value set by script. The origin guard runs before every key; a sensitive typing also
 * checks before every key that the field still has the focus. Then what the field holds is checked in the page (flags only):
 * - what was meant, exactly or as the page formatted it: done (`method: 'keys'`; a sign-in field also `landed: true`);
 * - nothing landed (keys that did not reach the field): typed once by script, and the result says so (`method: 'synthetic'`, `why`);
 * - something else (the page's mask, formatter or script changed it): an ordinary field keeps it (`adjusted: true`); a sign-in field is
 *   cleared and nothing is submitted (`FIELD_DID_NOT_KEEP`); a secret is never typed twice with keys.
 * Without the debugger, or when the field cannot get the focus, the script path types it (E58.25's sign-in check still applies).
 */
async function typeTrusted(tab: chrome.tabs.Tab, action: { selector: string; text: string; clear?: boolean; sensitive?: boolean; expect_origin?: string }) {
  const expect = action.expect_origin;
  const exp = expect ?? null;
  const clear = !!action.clear;
  const { selector, text } = action;
  const sensitive = !!action.sensitive || expect !== undefined;
  const settled = async () => {
    await pause(TYPE_SETTLE_MS);
    return (await inPage(tab.id!, pageTypeLanded, [selector, text, clear]).catch(() => ({ state: 'gone', login: false }))) as { state: string; login: boolean };
  };
  const emptyAndRefuse = async (): Promise<never> => {
    await inPage(tab.id!, pageTypeEmpty, [selector, exp]).catch(() => undefined);
    throw new ActionError(FIELD_DID_NOT_KEEP);
  };
  // The last resort: the value setter and an untrusted `input` event, which a site's bot sensor may notice. The result says so and why.
  const script = async (why: string, extra: Record<string, unknown> = {}) => {
    const typed = (await inPage(tab.id!, pageType, [selector, text, clear, false, exp])) as { landed?: boolean; login?: boolean };
    const out = { method: 'synthetic', why, ...extra };
    if (!typed.login || !clear) return out;
    const after = await settled();
    if (after.state === 'holds' || after.state === 'gone') return { ...out, landed: true };
    return emptyAndRefuse();
  };
  const isRefusal = (e: unknown) => e instanceof Error && (e.message.startsWith('origin_mismatch') || e.message === FIELD_LOST_FOCUS);
  const debuggerError = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
  if (!cdp.cdpAvailable()) return script('no_debugger');
  const guardOrigin = async () => {
    if (expect !== undefined) assertTabOrigin(await resolveTab(tab.id), expect);
  };
  // 1. A trusted click on the field, where a person clicks. Not reachable (covered, no layout): it is focused by script below.
  let where: { point?: { x: number; y: number } | null } = {};
  try {
    where = (await inPage(tab.id!, pageClickPoint, [selector, false])) as typeof where;
  } catch {
    // The focus step below says what is wrong with the selector or the field, with "nothing was typed".
  }
  if (where.point) {
    await guardOrigin();
    try {
      const at = await aim(tab.id!, selector, where.point);
      await guardOrigin();
      await cdp.pressAt(tab.id!, at.x, at.y);
    } catch (e) {
      return script('no_debugger', { debugger_error: debuggerError(e) });
    }
  }
  // 2. The field has the focus (checked in the page), its content selected for `clear`, or the caret at its end.
  const prep = (await inPage(tab.id!, pageTypeFocus, [selector, clear, exp])) as { focused: boolean; filled: boolean; needsEnd: boolean };
  if (!prep.focused) return script('not_focused');
  const paced = [...text].length <= KEY_PAUSE_MAX_CHARS;
  const beforeKey = async () => {
    if (paced) await pause(KEY_PAUSE_MS[0] + Math.random() * (KEY_PAUSE_MS[1] - KEY_PAUSE_MS[0]));
    await guardOrigin();
    if (sensitive) {
      const f = await inPage(tab.id!, pageTypeFocused, [selector]).catch(() => ({ focused: false }));
      if (!f.focused) throw new ActionError(FIELD_LOST_FOCUS);
    }
  };
  // 3. Trusted keys: Backspace over the selection, End when the caret could not be placed, then one key per character.
  try {
    if (prep.filled) {
      await guardOrigin();
      await cdp.pressKey(tab.id!, 'Backspace');
      await inPage(tab.id!, pageTypeEmpty, [selector, exp]);
    }
    if (prep.needsEnd) await cdp.pressKey(tab.id!, 'End');
    if (text !== '') await cdp.typeText(tab.id!, text, beforeKey);
  } catch (e) {
    if (isRefusal(e)) throw e instanceof ActionError ? e : new ActionError((e as Error).message);
    return script('no_debugger', { debugger_error: debuggerError(e) });
  }
  // 4. What the field holds now. A sign-in field is checked once its page settled (a site's own script may rewrite it, E58.25).
  let landed = (await inPage(tab.id!, pageTypeLanded, [selector, text, clear]).catch(() => ({ state: 'gone', login: false }))) as { state: string; login: boolean };
  if (landed.login) landed = await settled();
  const login = landed.login ? { landed: true } : {};
  if (landed.state === 'holds' || landed.state === 'gone') return { method: 'keys', ...login };
  if (landed.state === 'unchanged') return script('keys_did_not_land');
  if (landed.login) return emptyAndRefuse();
  return { method: 'keys', adjusted: true };
}

/** A sign-in field that did not keep what was typed (E58.25, E59.10): it was cleared, so "nothing was typed" also returns a secret. */
export const FIELD_DID_NOT_KEEP = 'the field did not keep what was typed (checked in the page): it was cleared and nothing was submitted; nothing was typed';

/**
 * Whether a field holds what was typed (E58.25): a password field by length, any other by value (case, spaces and punctuation aside, so
 * a site's own formatting still matches). Compared in the page; only the flag leaves it. Null: not a field that can be checked.
 */
export function pageFieldHolds(selector: string, text: string) {
  // A deep selector (`host >>> inner`, E55.1) is resolved by the helper `installDeepQuery` put in this frame first.
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLInputElement | null;
  if (!el || typeof (el as { value?: unknown }).value !== 'string') return { holds: null };
  const norm = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}@]/gu, '');
  const holds = el.type === 'password' ? [...el.value].length === [...text].length : el.value === text || norm(el.value) === norm(text);
  return { holds };
}

/**
 * Type into a segmented code field `pageCodeBoxes` prepared (E49.1): real keys
 * first, so the site's own auto-advance moves focus as for a person; then
 * verify in the page, and fill box by box when the keys did not land (no
 * auto-advance, or no debugger). The origin guard runs before every key and
 * before the fallback. The result holds counts only, never the text.
 */
async function typeCodeBoxes(tab: chrome.tabs.Tab, action: { selector: string; text: string; submit?: boolean; expect_origin?: string }) {
  const expect = action.expect_origin;
  // A person's pace between keys (E59.10), then the origin guard.
  const guard = async () => {
    await pause(KEY_PAUSE_MS[0] + Math.random() * (KEY_PAUSE_MS[1] - KEY_PAUSE_MS[0]));
    if (expect !== undefined) assertTabOrigin(await resolveTab(tab.id), expect);
  };
  try {
    await viaCdp(() => cdp.typeText(tab.id!, action.text, guard));
  } catch (e) {
    // A moved tab stops here; any other failure (no debugger) leaves the boxes to the fallback.
    if (e instanceof Error && e.message.startsWith('origin_mismatch')) throw e;
  }
  const args = (op: 'verify' | 'fill'): ['verify' | 'fill', string, string, string | null, boolean] => [op, action.selector, action.text, expect ?? null, !!action.submit];
  let r = await inPage(tab.id!, pageCodeBoxes, args('verify')).catch(() => ({ gone: true }) as const);
  if (!('gone' in r) && !r.matched) r = await inPage(tab.id!, pageCodeBoxes, args('fill'));
  if ('gone' in r) return { gone: true };
  if (!r.matched) throw new ActionError(`the code field has ${r.boxes} boxes and took ${r.filled} of ${[...action.text].length} characters`);
  if (action.submit) {
    await viaCdp(() => cdp.pressKey(tab.id!, 'Enter')).catch(() => inPage(tab.id!, pagePress, ['Enter', null]));
  }
  return { boxes: r.boxes, filled: r.filled, method: r.method };
}

const DEFAULT_MAX_MARKS = 120;

type ViewMark = { n?: number; text?: string; name?: string; placeholder?: string; role?: string };
type ViewInfo = { width: number; height: number; dpr: number; url?: string; title?: string; marks?: ViewMark[]; coverage?: Record<string, unknown> };

/**
 * Capture the visible area of a tab. With `marks`, number the interactive
 * elements first. With `mask` (#539), cover the sensitive regions first
 * (mask.ts) and wait one frame so the boxes are painted: the capture never
 * sees them uncovered. A page that cannot be masked fails with
 * `mask_unavailable` and no image. Marks and boxes are removed in `finally`.
 */
async function screenshot(tabId: number | undefined, marks: boolean, mask: boolean, deep = false) {
  let tab = await resolveTab(tabId);
  const unavailable = (e: unknown) =>
    new ActionError(`${MASK_UNAVAILABLE}: ${(e instanceof Error ? e.message : String(e)).replace(/^mask_unavailable:\s*/, '')}`);
  let patterns: MaskPattern[] = [];
  if (mask) {
    try {
      patterns = await loadSensitivePatterns();
    } catch (e) {
      throw unavailable(e);
    }
  }
  let info: ViewInfo | null = null;
  let masked: number | undefined;
  try {
    try {
      info = marks
        ? deep
          ? ((await inPage(tab.id!, pageInspectorMarks, [DEFAULT_MAX_MARKS, MARKS_ID, mask, null])) as ViewInfo)
          : await inPage(tab.id!, pageMarks, [DEFAULT_MAX_MARKS, MARKS_ID, mask])
        : await inPage(tab.id!, pageViewport, []);
    } catch (e) {
      // Pages that refuse scripts (chrome://, the web store) are still
      // captured, unless the picture must be masked.
      if (mask) throw unavailable(e);
    }
    if (mask) {
      try {
        const r = await inPage(tab.id!, pageMask, [patterns, MASK_ID, MAX_MASK_BOXES]);
        if (typeof (r as { masked?: unknown } | null)?.masked !== 'number') throw new Error('the page did not report what it masked');
        masked = (r as { masked: number }).masked;
        await inPage(tab.id!, pageNextFrame, []);
      } catch (e) {
        throw unavailable(e);
      }
    }
    let data: string;
    try {
      if (!cdp.cdpAvailable()) throw new Error('no debugger');
      // A sign-in typed with the node's own keyboard (E59.13) is still going on in this tab: no debugger for a picture.
      if (cdp.isQuiet(tab.id!)) throw new Error('quiet');
      data = await cdp.captureViewport(tab.id!);
    } catch {
      if (!tab.active) tab = (await chrome.tabs.update(tab.id!, { active: true })) ?? tab;
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
      data = dataUrl.slice(dataUrl.indexOf(',') + 1);
    }
    if (info) data = await toCssPixels(data, info.width, info.height, info.dpr);
    // E55.2: the inspector marks the page could not name are named from Chrome's accessibility tree, when the debugger is there.
    if (deep && info?.marks?.some((m) => !m.name)) {
      try {
        if (cdp.cdpAvailable() && !cdp.isQuiet(tab.id!)) {
          const named = await cdp.axNames(tab.id!, info.marks.filter((m) => !m.name && typeof m.n === 'number').map((m) => m.n!));
          let fromTree = 0;
          info.marks = info.marks.map((m) => {
            const ax = typeof m.n === 'number' ? named.get(m.n) : undefined;
            if (!ax) return m;
            fromTree += 1;
            return { ...m, name: ax.name, ...(m.role ? {} : ax.role ? { role: ax.role } : {}) };
          });
          if (info.coverage) info.coverage = { ...info.coverage, namedByChrome: fromTree, unnamed: Math.max(0, Number(info.coverage.unnamed ?? 0) - fromTree) };
        }
      } catch {
        // No accessibility tree for this tab: the page's own names stand.
      }
    }
    // Next to a masked picture, the marks' labels are masked too (and their names and placeholders, E55.2).
    const masked1 = (v: unknown) => (typeof v === 'string' ? maskText(v, patterns) : v);
    const markList = marks
      ? (info?.marks ?? []).map((m) =>
          mask
            ? { ...m, ...(typeof m.text === 'string' ? { text: masked1(m.text) as string } : {}), ...(typeof m.name === 'string' ? { name: masked1(m.name) as string } : {}), ...(typeof m.placeholder === 'string' ? { placeholder: masked1(m.placeholder) as string } : {}) }
            : m,
        )
      : undefined;
    return {
      mime: 'image/jpeg',
      data,
      tab_id: tab.id,
      url: info?.url ?? tab.url,
      title: info?.title ?? tab.title,
      ...(info ? { width: info.width, height: info.height } : {}),
      ...(marks ? { marks: markList } : {}),
      ...(marks && deep && info?.coverage ? { coverage: info.coverage } : {}),
      ...(mask ? { masked } : {}),
    };
  } finally {
    if (mask) await inPage(tab.id!, pageClearMask, [MASK_ID]).catch(() => undefined);
    if (marks && info) await inPage(tab.id!, deep ? pageClearInspectorMarks : pageClearMarks, [MARKS_ID]).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------

/**
 * What is at a point (E55.3): the element under it, through open shadow roots and same-origin frames, climbed to the nearest
 * interactive element, named as a mark is (Chrome's accessibility tree when the page cannot name it). Reads only.
 */
async function inspectAt(tabId: number, x: number, y: number): Promise<Record<string, unknown>> {
  const r = (await inPage(tabId, pageInspectorMarks, [0, MARKS_ID, false, { x, y }])) as Record<string, unknown>;
  const tagged = r.found === true && !r.name && !(typeof r.frame === 'string' && r.frame !== 'same');
  if (!tagged) return r;
  try {
    const ax = cdp.cdpAvailable() ? (await cdp.axNames(tabId, [0])).get(0) : undefined;
    if (ax) return { ...r, name: ax.name, ...(r.role ? {} : ax.role ? { role: ax.role } : {}) };
  } catch {
    // No accessibility tree: the page's description stands.
  } finally {
    await inPage(tabId, pageClearInspectorMarks, [MARKS_ID]).catch(() => undefined);
  }
  return r;
}

/** Refuse, and record, a navigation the session's allowed sites do not cover (#508). */
function refuseOutsideAllowed(url: string): void {
  const allowed = currentAllowed();
  if (urlAllowed(url, allowed)) return;
  const host = urlHost(url) ?? url;
  recordBlocked(host);
  throw new ActionError(`navigation_blocked: ${host} is not in this session's allowed sites (${allowed.join(', ')})`);
}

/** The live view's "a secret is being typed" of each tab an OS-typed secret is in (E59.13): ended by `os_end`, or by its own timer. */
const osSensitive = new Map<number, () => void>();

function endOsSensitive(tabId: number): void {
  const end = osSensitive.get(tabId);
  osSensitive.delete(tabId);
  end?.();
}

/**
 * One step of a sign-in the node agent types and clicks with the node's own keyboard and mouse (E59.13, #1321; see `OsAction`). Reads
 * only through `chrome.scripting` and `chrome.tabs`/`chrome.windows`: never the debugger, which `os_begin` holds off the tab.
 */
async function osStep(action: OsAction, deadline: number): Promise<unknown> {
  const tab = await resolveTab(action.tab_id);
  const tabId = tab.id!;
  switch (action.type) {
    case 'os_begin': {
      assertTabOrigin(tab, action.expect_origin);
      await cdp.hold(tabId);
      // The tab in front, its window focused: the node's keys and clicks go to the window that has the focus.
      if (!tab.active) await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
      if (action.sensitive && !osSensitive.has(tabId)) {
        const end = sensitiveTyping();
        osSensitive.set(tabId, end);
        // A lost `os_end` (the agent stopped) never leaves the live view withheld for longer than a hold lasts.
        setTimeout(() => {
          if (osSensitive.get(tabId) === end) endOsSensitive(tabId);
        }, cdp.HOLD_MAX_MS);
      }
      return { tab_id: tabId, window_id: tab.windowId, origin: originOf(tab.url) };
    }
    case 'os_target': {
      assertTabOrigin(tab, action.expect_origin);
      let point: { x: number; y: number } | null = null;
      let disabled = false;
      if (typeof action.selector === 'string') {
        type Where = { point: { x: number; y: number } | null; why?: string; disabled: boolean; top?: string };
        let where = (await inPage(tabId, pageClickPoint, [action.selector, false])) as Where;
        // Covered for a moment (E58.14): a card still sliding in. Look again shortly, as a click does.
        for (let i = 0; i < 2 && !where.point && where.why === 'covered' && remaining(deadline) > CLICK_RELOOK_MS; i += 1) {
          await new Promise((r) => setTimeout(r, CLICK_RELOOK_MS));
          where = (await inPage(tabId, pageClickPoint, [action.selector, true])) as Where;
        }
        if (!where.point) return { point: null, why: where.why ?? 'unreachable', ...(where.top ? { top: where.top } : {}) };
        point = where.point;
        disabled = where.disabled;
      } else if (typeof action.x === 'number' && typeof action.y === 'number') {
        point = { x: action.x, y: action.y };
      } else {
        throw new ActionError('os_target needs a selector or a point');
      }
      const g = (await inPage(tabId, pageOsArm, [action.selector ?? null, point.x, point.y])) as PageGeometry;
      const zoom = await chrome.tabs.getZoom(tabId).catch(() => 1);
      // `scale` and `key` let the agent turn a mouse event's screen position into the viewport's exact place on the screen, and keep
      // it for this window while its geometry holds (E59.15, #1327).
      return { point, screen: screenPoint(point, g, zoom), dpr: g.dpr, scale: screenScale(g, zoom), key: geometryKey(tab.windowId, g), view: { w: g.iw, h: g.ih }, disabled, ...(g.frame ? { frame: true } : {}) };
    }
    case 'os_check': {
      assertTabOrigin(tab, action.expect_origin, action.after_typing ? ORIGIN_MISMATCH_AFTER_TYPING : ORIGIN_MISMATCH);
      let focusedWindow: boolean | null = null;
      try {
        focusedWindow = (await chrome.windows.get(tab.windowId)).focused;
      } catch {
        focusedWindow = null;
      }
      const front = tab.active !== false && focusedWindow !== false;
      const sel = action.selector ?? null;
      const seen = (await inPage(tabId, pageOsCheck, [sel]).catch(() => ({ armed: false, hovered: false, last: null }))) as { hovered: boolean; last: { cx: number; cy: number; sx: number; sy: number } | null };
      const focus = action.focus && sel ? ((await inPage(tabId, pageTypeFocused, [sel]).catch(() => ({ focused: false }))) as { focused: boolean }).focused : undefined;
      const attached = await cdp.debuggerAttached(tabId);
      const out: Record<string, unknown> = { front, hovered: seen.hovered, last: seen.last, debugger_attached: attached };
      if (focus !== undefined) out.focused = focus;
      if (action.landed && sel) {
        // What the field holds now, as a trusted typing checks it (E58.25, E59.10): flags only, never the value.
        const { text, clear } = action.landed;
        let landed = (await inPage(tabId, pageTypeLanded, [sel, text, clear]).catch(() => ({ state: 'gone', login: false }))) as { state: string; login: boolean };
        if (landed.login) {
          await new Promise((r) => setTimeout(r, TYPE_SETTLE_MS));
          landed = (await inPage(tabId, pageTypeLanded, [sel, text, clear]).catch(() => ({ state: 'gone', login: false }))) as { state: string; login: boolean };
        }
        if (landed.login && landed.state === 'changed') {
          await inPage(tabId, pageTypeEmpty, [sel, action.expect_origin ?? null]).catch(() => undefined);
          throw new ActionError(FIELD_DID_NOT_KEEP);
        }
        out.landed = landed.state === 'gone' ? 'holds' : landed.state;
        out.login = landed.login;
      }
      return out;
    }
    case 'os_focus': {
      assertTabOrigin(tab, action.expect_origin);
      if (typeof action.selector !== 'string' || !action.selector) throw new ActionError('os_focus needs a selector');
      const r = (await inPage(tabId, pageOsFocus, [action.selector]).catch(() => ({ found: false, focused: false }))) as { found: boolean; focused: boolean };
      // As the focus check before every key reads it (frames included).
      const focused = r.found ? ((await inPage(tabId, pageTypeFocused, [action.selector]).catch(() => ({ focused: false }))) as { focused: boolean }).focused : false;
      return { found: r.found, focused };
    }
    case 'os_boxes': {
      if (typeof action.selector !== 'string' || !action.selector) throw new ActionError('os_boxes needs a selector');
      const expect = action.expect_origin ?? null;
      if (action.op === 'verify') {
        // After the last character the page may be gone, to another origin too (a site that submits by itself): the text is never handed
        // to that page, and there is nothing to check.
        if (expect !== null && originOf(tab.url) !== expect) return { gone: true };
        return await inPage(tabId, pageCodeBoxes, ['verify', action.selector, action.text, expect, action.focus_last === true]).catch(() => ({ gone: true }));
      }
      assertTabOrigin(tab, action.expect_origin);
      // Only the length matters here: the page is not given the text.
      const blank = '0'.repeat(Math.min(64, Math.max(0, Math.floor(action.chars))));
      if (action.op === 'prepare') return await inPage(tabId, pageCodeBoxes, ['prepare', action.selector, blank, expect, false]);
      if (action.op === 'at') return await inPage(tabId, pageCodeBoxes, [action.focus ? 'focus' : 'at', action.selector, blank, expect, false, action.at]);
      throw new ActionError('os_boxes needs an op');
    }
    case 'os_end': {
      await inPage(tabId, pageOsDisarm, []).catch(() => undefined);
      const during = cdp.release(tabId);
      endOsSensitive(tabId);
      cdp.quiet(tabId, Math.max(0, Math.floor(action.quiet_ms ?? 0)));
      return { released: true, attached_during: during };
    }
  }
}

/**
 * Move the pointer to an element's point along a human path (E59.10, #1315), then look again where the element is: one that moved while
 * the pointer travelled (a card sliding in, a page laying out) is clicked where it is now. The debugger's failure propagates.
 */
async function aim(tabId: number, selector: string, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
  await cdp.moveTo(tabId, point.x, point.y);
  try {
    const again = (await inPage(tabId, pageClickPoint, [selector, true])) as { point?: { x: number; y: number } | null };
    return again.point ?? point;
  } catch {
    return point;
  }
}

/** How long a click waits before looking again at an element that was covered (E58.14): a card sliding in, a page laying out. */
export const CLICK_RELOOK_MS = 250;

/** How long, at most, a click waits for a fading or invisible layer over the element to go (E59.12, #1319), and how often it looks. */
export const COVER_WAIT_MS = 1_200;
export const COVER_RELOOK_MS = 200;

let extVersion: Promise<string | undefined> | null = null;

/**
 * This extension's version as a run export shows it (E58.14, #1236): the manifest's version (a node's signed build carries the release
 * build number) and the commit it was built from (`build-info.json`, written by build.js). Undefined outside an extension.
 */
export function extensionVersion(): Promise<string | undefined> {
  if (!extVersion) {
    extVersion = (async () => {
      let version: string | undefined;
      try {
        version = chrome.runtime.getManifest().version;
      } catch {
        return undefined;
      }
      if (!version) return undefined;
      try {
        const info = (await (await fetch(chrome.runtime.getURL('build-info.json'))).json()) as { commit?: unknown };
        if (typeof info.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(info.commit)) return `${version}+${info.commit.slice(0, 7)}`;
      } catch {
        // An unpacked build without build-info.json: the manifest's version alone.
      }
      return version;
    })();
  }
  return extVersion;
}

/** Forget the cached version (tests). */
export function resetExtensionVersion() {
  extVersion = null;
}

/** Execute one remote action. Throws ActionError on failure. */
export async function executeAction(action: RemoteAction, deadline: number, session?: string): Promise<unknown> {
  // A selector escaped twice (E58.25, #1272): the once-escaped form, checked in the page. Only a selector with a doubled backslash.
  if ((action.type === 'type' || action.type === 'click' || action.type === 'wait_for' || action.type === 'press') && typeof action.selector === 'string' && action.selector.includes('\\\\') && !action.selector.includes('>>>')) {
    const tab = await resolveTab(action.tab_id);
    const fixed = await inPage(tab.id!, pageSelector, [action.selector]);
    action = { ...action, selector: fixed.selector } as RemoteAction;
  }
  switch (action.type) {
    case 'navigate': {
      if (!isNavigableUrl(action.url)) throw new ActionError('not an openable URL (javascript: URLs are refused: use evaluate)');
      refuseOutsideAllowed(action.url);
      const tab = await resolveTab(action.tab_id);
      const loaded = waitForTabComplete(tab.id!, Math.min(remaining(deadline), DEFAULT_NAV_TIMEOUT_MS));
      await chrome.tabs.update(tab.id!, { url: action.url });
      const done = await loaded;
      return { tab_id: tab.id, url: done.url, title: done.title };
    }
    case 'click': {
      // A real, trusted mouse click at the element (E52.1, #1016); the script click only when the mouse cannot reach it.
      const tab = await resolveTab(action.tab_id);
      // E58.14: which extension ran the click, so a run export tells (the console records it once per run).
      const ext = await extensionVersion();
      const extOf = ext ? { ext } : {};
      type Where = { point: { x: number; y: number } | null; why?: string; disabled: boolean; via?: string; top?: string; matches?: number };
      let where = (await inPage(tab.id!, pageClickPoint, [action.selector, false])) as Where;
      // Covered for a moment (E58.14): a card still sliding in, a page still laying out. Look again shortly before treating it as covered.
      for (let i = 0; i < 2 && !where.point && where.why === 'covered'; i += 1) {
        await new Promise((r) => setTimeout(r, CLICK_RELOOK_MS));
        where = (await inPage(tab.id!, pageClickPoint, [action.selector, true])) as Where;
      }
      // In a dialog, sheet or menu that is closed (E61.22): it may be opening, so it gets the time a layer gets; then the click fails. A
      // script click would run a control the person at the screen cannot see, and report it as done.
      for (const started = Date.now(); !where.point && where.why === 'closed' && Date.now() - started < COVER_WAIT_MS && remaining(deadline) > COVER_RELOOK_MS; ) {
        await new Promise((r) => setTimeout(r, COVER_RELOOK_MS));
        where = (await inPage(tab.id!, pageClickPoint, [action.selector, true])) as Where;
      }
      if (!where.point && where.why === 'closed') {
        throw new ActionError(`${action.selector} is not on screen: it is inside ${where.top || 'a dialog or menu'}, which is closed (invisible, and it ignores the mouse). Nothing was clicked. The page is not asking that question; act on what the screenshot shows, or open it first with its own control.`);
      }
      // A banner covers the element (E58.9, #1223): close it with its own close control (a real click), or scroll the element clear of
      // it, and look again, before any script click. Twice at most: a cookie bar and an app bar can both be there.
      let cleared: 'closed' | 'scrolled' | 'dialog' | 'waited' | undefined;
      for (let i = 0; i < 2 && !where.point && where.why === 'covered'; i += 1) {
        const u = (await inPage(tab.id!, pageUncover, [action.selector])) as { close?: { x: number; y: number }; scrolled?: boolean; none?: string };
        if (u.close) {
          try {
            await cdp.clickAt(tab.id!, u.close.x, u.close.y);
          } catch {
            break;
          }
          cleared = 'closed';
          await new Promise((r) => setTimeout(r, 300));
        } else if (u.scrolled) cleared = cleared ?? 'scrolled';
        else break;
        where = (await inPage(tab.id!, pageClickPoint, [action.selector, true])) as Where;
      }
      // A dialog or an invisible layer on top (E59.12, #1319): AT&T's "Heads up" modal, transparent or still fading, over its saved-user
      // button. Wait for a fading or invisible layer to go; press a dialog's own dismissal control with a real click (an invisible one
      // only once waiting did not clear it). Bounded: COVER_WAIT_MS of waiting and two presses at most. Nothing is removed from the page.
      let cover: string | undefined;
      if (!where.point && where.why === 'covered') {
        const started = Date.now();
        let presses = 0;
        let waited = false;
        for (let i = 0; i < 8 && !where.point && where.why === 'covered'; i += 1) {
          const c = (await inPage(tab.id!, pageCover, [action.selector]).catch(() => ({ kind: 'none' }))) as { kind: string; control?: { x: number; y: number } };
          cover = c.kind;
          const canWait = Date.now() - started < COVER_WAIT_MS;
          if ((c.kind === 'dialog' || (c.kind === 'ghost' && (waited || !canWait))) && c.control && presses < 2) {
            try {
              await cdp.clickAt(tab.id!, c.control.x, c.control.y);
            } catch {
              break;
            }
            presses += 1;
            cleared = 'dialog';
            await new Promise((r) => setTimeout(r, 300));
          } else if ((c.kind === 'fading' || c.kind === 'ghost') && canWait) {
            waited = true;
            await new Promise((r) => setTimeout(r, COVER_RELOOK_MS));
          } else break;
          where = (await inPage(tab.id!, pageClickPoint, [action.selector, true])) as Where;
          if (where.point && !cleared) cleared = 'waited';
        }
      }
      let debuggerError: string | undefined;
      if (where.point) {
        let { x, y } = where.point;
        try {
          // The pointer travels there first (E59.10); a control that moved meanwhile (a card sliding in) is aimed at where it is now.
          ({ x, y } = await aim(tab.id!, action.selector, where.point));
          await cdp.pressAt(tab.id!, x, y);
          return { method: 'pointer', x, y, disabled: where.disabled, ...(where.via ? { via: where.via } : {}), ...(cleared ? { cleared } : {}), ...extOf };
        } catch (e) {
          // No debugger on this tab (a DevTools window, a restricted page): fall through to the script click, and say why.
          debuggerError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
        }
      }
      // The last resort: a script click, which a page may ignore. The result says so, why, and what was tried first.
      await inPage(tab.id!, pageClick, [action.selector]);
      return {
        method: 'synthetic',
        why: where.point ? 'no_debugger' : where.why,
        disabled: where.disabled,
        ...(cleared ? { cleared } : {}),
        ...(!where.point && where.top ? { top: where.top } : {}),
        ...(!where.point && (cover === 'ghost' || cover === 'fading') ? { cover: 'invisible' } : {}),
        ...(where.matches && where.matches > 1 ? { matches: where.matches } : {}),
        ...(debuggerError ? { debugger_error: debuggerError } : {}),
        ...extOf,
      };
    }
    case 'type': {
      const tab = await resolveTab(action.tab_id);
      assertTabOrigin(tab, action.expect_origin);
      if ([...action.text].length > 1) {
        // No answer (a page script that threw) is "not a code-box group": the field is typed as any other (E58.25, #1272).
        const prep = await inPage(tab.id!, pageCodeBoxes, ['prepare', action.selector, action.text, action.expect_origin ?? null, false]).catch((e) => {
          if (e instanceof Error && e.message.startsWith('origin_mismatch')) throw e;
          return null;
        });
        if (prep?.group) return typeCodeBoxes(tab, action);
      }
      const typed = await typeTrusted(tab, action);
      if (!action.submit) return typed;
      // Type, then submit (E52.12, #1030; E52.13, #1046): a field in a form submits its form (`requestSubmit`, which does not depend on
      // the window's keyboard focus); a composer outside a form gets a real, trusted Enter, which a script Enter is not. The tab's origin
      // is checked again before either; without the debugger, the script Enter as before.
      assertTabOrigin(await resolveTab(tab.id), action.expect_origin, ORIGIN_MISMATCH_AFTER_TYPING);
      const viaForm = await inPage(tab.id!, pageSubmitForm, [action.selector, action.expect_origin ?? null]);
      if (viaForm?.submitted) return { ...(typed ?? {}), submitted: 'form' };
      try {
        await cdp.pressKey(tab.id!, 'Enter');
        return { ...(typed ?? {}), submitted: 'keys' };
      } catch {
        await inPage(tab.id!, pagePress, ['Enter', action.selector]);
        return { ...(typed ?? {}), submitted: 'synthetic' };
      }
    }
    case 'press': {
      // A real, trusted key press at the focus (E52.12, #1030); the script key events only when the debugger is not available.
      const tab = await resolveTab(action.tab_id);
      await inPage(tab.id!, pageFocusFor, [action.selector ?? null]);
      try {
        await cdp.pressKey(tab.id!, action.key);
        return { method: 'keys' };
      } catch {
        await inPage(tab.id!, pagePress, [action.key, action.selector ?? null]);
        return { method: 'synthetic' };
      }
    }
    case 'scroll': {
      const tab = await resolveTab(action.tab_id);
      return inPage(tab.id!, pageScroll, [action.dx ?? 0, action.dy ?? 0, action.selector ?? null]);
    }
    case 'text': {
      const tab = await resolveTab(action.tab_id);
      return inPage(tab.id!, pageText, [action.selector ?? null, action.max_chars ?? DEFAULT_TEXT_CHARS]);
    }
    case 'elements': {
      const tab = await resolveTab(action.tab_id);
      return inPage(tab.id!, pageElements, [action.max_elements ?? DEFAULT_MAX_ELEMENTS]);
    }
    case 'wait_for': {
      const tab = await resolveTab(action.tab_id);
      const until = Math.min(deadline, Date.now() + (action.timeout_ms ?? 10_000));
      for (;;) {
        try {
          const r = await inPage(tab.id!, pageExists, [action.selector]);
          if (r.found) return {};
        } catch {
          // Page may be mid-navigation; keep polling.
        }
        if (Date.now() >= until) throw new ActionError(`timed out waiting for ${action.selector}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    case 'screenshot':
      return screenshot(action.tab_id, !!action.marks, !!action.mask, !!action.deep);
    case 'evaluate': {
      const tab = await resolveTab(action.tab_id);
      return viaCdp(() => cdp.evaluate(tab.id!, action.script, !!action.await_promise, answerBudget(deadline)));
    }
    case 'click_at': {
      const tab = await resolveTab(action.tab_id);
      // E55.3: with `report`, what is under the point, read before the click (the click itself never depends on it).
      const hit = action.report ? await inspectAt(tab.id!, action.x, action.y).catch(() => null) : null;
      await viaCdp(() => cdp.clickAt(tab.id!, action.x, action.y, { button: action.button, clickCount: action.click_count, modifiers: action.modifiers }));
      return action.report ? { hit } : {};
    }
    case 'inspect': {
      const tab = await resolveTab(action.tab_id);
      return inspectAt(tab.id!, action.x, action.y);
    }
    case 'mouse': {
      const tab = await resolveTab(action.tab_id);
      await viaCdp(() => cdp.mouse(tab.id!, action.op, action.x, action.y, action.button));
      return {};
    }
    case 'drag': {
      const tab = await resolveTab(action.tab_id);
      await viaCdp(() => cdp.drag(tab.id!, { x: action.from_x, y: action.from_y }, { x: action.to_x, y: action.to_y }, action.steps ?? 10));
      return {};
    }
    case 'scroll_at': {
      const tab = await resolveTab(action.tab_id);
      await viaCdp(() => cdp.wheel(tab.id!, action.x, action.y, action.dx ?? 0, action.dy ?? 0));
      return {};
    }
    case 'type_keys': {
      const tab = await resolveTab(action.tab_id);
      const expect = action.expect_origin;
      assertTabOrigin(tab, expect);
      // Keystrokes go to whatever has focus, one event at a time: the tab is checked again before each, so a page that
      // navigates part-way stops the typing (the rest is not sent).
      const guard = expect === undefined ? undefined : async () => assertTabOrigin(await resolveTab(tab.id), expect);
      const typeIt = () => viaCdp(() => cdp.typeText(tab.id!, action.text, guard));
      await typeIt();
      return {};
    }
    case 'key': {
      const tab = await resolveTab(action.tab_id);
      await viaCdp(() => cdp.pressKey(tab.id!, action.key, action.modifiers ?? []));
      return {};
    }
    case 'tabs': {
      const tabs = await chrome.tabs.query({});
      // The window actions without a tab_id use (#590): the control plane
      // reads a tab's origin from this listing and must pick the same tab.
      let focusedWindow: number | undefined;
      try {
        focusedWindow = (await chrome.windows?.getLastFocused?.())?.id;
      } catch {
        // Unknown: `last_focused` is then omitted.
      }
      return {
        tabs: tabs.map((t) => ({
          id: t.id,
          window_id: t.windowId,
          url: t.url,
          title: t.title,
          active: t.active,
          ...(focusedWindow !== undefined ? { last_focused: t.windowId === focusedWindow } : {}),
        })),
      };
    }
    case 'new_tab': {
      if (action.url !== undefined && !isNavigableUrl(action.url)) {
        throw new ActionError('not an openable URL (javascript: URLs are refused: use evaluate)');
      }
      if (action.url !== undefined) refuseOutsideAllowed(action.url);
      const tab = await chrome.tabs.create({ url: action.url ?? 'about:blank', active: true });
      if (action.url) await waitForTabComplete(tab.id!, Math.min(remaining(deadline), DEFAULT_NAV_TIMEOUT_MS)).catch(() => undefined);
      return { tab_id: tab.id };
    }
    case 'activate_tab': {
      const tab = await resolveTab(action.tab_id);
      await chrome.tabs.update(tab.id!, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return {};
    }
    case 'close_tab': {
      await resolveTab(action.tab_id);
      await chrome.tabs.remove(action.tab_id);
      return {};
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const tab = await resolveTab(action.tab_id);
      const loaded = waitForTabComplete(tab.id!, Math.min(remaining(deadline), DEFAULT_NAV_TIMEOUT_MS));
      if (action.type === 'reload') {
        await chrome.tabs.reload(tab.id!);
      } else {
        const delta = action.type === 'back' ? -1 : 1;
        try {
          if (delta < 0) await chrome.tabs.goBack(tab.id!);
          else await chrome.tabs.goForward(tab.id!);
        } catch {
          // chrome.tabs.goBack/goForward follow the browser UI and skip entries
          // the page created without a user gesture. history.go() from the
          // page itself does not skip them.
          await inPage(tab.id!, pageHistoryGo, [delta]);
        }
      }
      await loaded.catch(() => undefined);
      return {};
    }
    case 'record_start': {
      const tab = await resolveTab(action.tab_id);
      return viaRecorder(() => recordStart(tab.id!, action.max_width, action.quality));
    }
    case 'record_pull':
      return viaRecorder(() => recordPull(action.recording_id));
    case 'live_frame': {
      // The console's live view (#1300): the newest picture of the tab, beside the session's other actions.
      const tab = await resolveTab(action.tab_id);
      return viaRecorder(() => liveFrame(tab.id!, { after: action.after, waitMs: action.wait_ms, maxWidth: action.max_width, quality: action.quality }));
    }
    case 'record_pause':
      return viaRecorder(async () => recordPause(action.recording_id, action.paused));
    case 'record_stop':
      return viaRecorder(() => recordStop(action.recording_id));
    case 'upload_set': {
      const tab = await resolveTab(action.tab_id);
      return viaUpload(() => uploadSet(tab.id!, action, { fileAccess, clickPoint: uploadClickPoint }));
    }
    case 'upload_check': {
      const tab = await resolveTab(action.tab_id);
      return viaUpload(() => uploadCheck(tab.id!, action));
    }
    case 'webauthn_arm': {
      const tab = await resolveTab(action.tab_id);
      await inMain(tab.id!, pageWebauthnArm, [action.kind, WEBAUTHN_HOLD_MS]);
      return { armed: true, tab_id: tab.id };
    }
    case 'webauthn_pending': {
      const tab = await resolveTab(action.tab_id);
      return webauthnPending(tab.id!, Math.min(action.wait_ms, answerBudget(deadline)));
    }
    case 'webauthn_resolve': {
      const tab = await resolveTab(action.tab_id);
      return inMain(tab.id!, pageWebauthnResolve, [action.request_id, action.credential ?? null, !!action.passthrough]);
    }
    // Downloads (#1144). The session is the frame's, never the action's: a session only ever reaches its own downloads.
    case 'downloads_poll':
      return pollDownloads(session, action.since);
    case 'download_url': {
      // It sends the profile's cookies: http or https only, and inside the session's allowed sites.
      if (!/^https?:\/\//i.test(action.url.trim()) || !isNavigableUrl(action.url)) throw new ActionError('download_url takes an http or https address');
      refuseOutsideAllowed(action.url);
      return startDownload(session, action.url.trim(), currentAllowed());
    }
    case 'download_cancel':
      return cancelDownload(session, action.download_id);
    case 'download_release':
      return releaseDownload(session, action.download_id);
    case 'print_pdf': {
      const tab = await resolveTab(action.tab_id);
      return printPdf(session, tab, { landscape: action.landscape === true, background: action.background !== false }, Math.min(PRINT_PDF_TIMEOUT_MS, answerBudget(deadline)));
    }
    case 'save_dialog_state':
      return saveDialogState(session);
    case 'os_begin':
    case 'os_target':
    case 'os_check':
    case 'os_focus':
    case 'os_boxes':
    case 'os_end':
      return osStep(action, deadline);
    default:
      throw new ActionError(`unsupported action ${(action as { type?: string }).type}`);
  }
}

/**
 * The extension answers this long before the action's deadline, so the host
 * agent can still report a clear failure before the control plane gives up on
 * the action as "not reported in time" (#382).
 */
export const REPLY_MARGIN_MS = 3_000;

/** How long an action may run before the extension answers anyway. */
export function answerBudget(deadline: number, now = Date.now()): number {
  const window = Math.max(0, deadline - now);
  return Math.max(0, window - Math.min(REPLY_MARGIN_MS, Math.floor(window / 4)));
}

/** The actions whose result carries what the page holds: a typed secret is replaced with `[secret]` in them (E49.3). */
const READS_PAGE = new Set<string>(['evaluate', 'text', 'elements']);

/** The actions that resolve no tab of their own (`new_tab` is recorded from its result). */
const NO_TAB = new Set<string>(['tabs', 'new_tab', 'live_frame', 'record_pull', 'record_pause', 'record_stop', 'downloads_poll', 'download_url', 'download_cancel', 'download_release', 'save_dialog_state']);

/**
 * Record, for attribution (#1142), the tab the session's action lands on:
 * the same `resolveTab` answer the action is about to get. It changes
 * nothing about which tab that is, and a failure here never fails the action.
 */
async function ownActionTab(session: string, action: RemoteAction): Promise<void> {
  if (NO_TAB.has(action.type)) return;
  try {
    const tab = await resolveTab((action as { tab_id?: number }).tab_id);
    await own(session, tab.id);
  } catch {
    // No such tab: the action reports it.
  }
}

/** Record the tab a session's `new_tab` created. */
async function ownCreatedTab(session: string, result: unknown): Promise<void> {
  try {
    const id = (result as { tab_id?: unknown } | null)?.tab_id;
    if (typeof id === 'number') await own(session, id);
  } catch {
    // Attribution only.
  }
}

/** Handle one request frame and build the response frame. */

export async function handleRequest(req: BridgeRequest): Promise<BridgeResponse> {
  const deadline = req.deadline_ms ?? Date.now() + DEFAULT_NAV_TIMEOUT_MS;
  const budget = answerBudget(deadline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A page that never answers (a promise that never settles, an open
  // dialog, a busy main thread) must not leave the action unanswered.
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ActionError(`${req.action.type} did not finish within ${Math.round(budget / 1000)} s: the page is not responding (a script still running, or an open dialog)`)),
      budget,
    );
  });
  // Reported with this response: what was blocked since the last action and
  // during this one. Taken in `finally` so a failure reports them too.
  const session = readSessionId(req.session_id);
  // A live frame (#1300) runs beside the session's actions: it never takes the blocked navigations or started downloads the next
  // action reports.
  const beside = req.action.type === 'live_frame';
  let endSensitive: (() => void) | null = null;
  const withBlocked = async (r: BridgeResponse): Promise<BridgeResponse> => {
    if (beside) return r;
    const nb = takeBlocked();
    const out = nb.length ? { ...r, navigation_blocked: nb } : r;
    if (session === undefined) return out;
    // The downloads that began for this session since its previous action
    // (#1144): a click that started one is told so without a poll. Never
    // another session's, and a failure here never fails the action.
    const started = await takeStarted(session).catch(() => []);
    return started.length ? { ...out, downloads_started: started } : out;
  };
  try {
    await applyAllowedDomains(req.allowed_domains);
    // How this Chrome is run and the file cap (#1144); an older agent names neither.
    await setDownloadPolicy({ mode: req.browser_mode, maxFileBytes: req.max_file_bytes }).catch(() => undefined);
    const a = req.action;
    // A secret the fabric types is remembered, so a later read cannot hand it back (E49.3).
    if ((a.type === 'type' || a.type === 'type_keys') && a.sensitive) rememberTyped(a.text);
    // The same for a secret the node agent types with the node's own keyboard (E59.13): it names the text it is about to type.
    if (a.type === 'os_begin' && a.sensitive && typeof a.remember === 'string') rememberTyped(a.remember);
    // And the live view keeps and captures no frame while it is typed (#1300).
    if ((a.type === 'type' || a.type === 'type_keys') && a.sensitive) endSensitive = sensitiveTyping();
    const run = async () => {
      if (session !== undefined) await ownActionTab(session, a);
      const out = await executeAction(a, deadline, session);
      if (session !== undefined && a.type === 'new_tab') await ownCreatedTab(session, out);
      return out;
    };
    const work = run();
    // The typing may outlast its answer (a page that stopped responding): the live view waits for the typing itself.
    if (endSensitive) {
      const end = endSensitive;
      endSensitive = null;
      void work.then(end, end);
    }
    const raw = await Promise.race([work, late]);
    const result = READS_PAGE.has(a.type) ? scrubTyped(raw) : raw;
    return withBlocked({ type: 'response', id: req.id, ok: true, result });
  } catch (e) {
    const error = scrubTyped(e instanceof Error ? e.message : String(e));
    return withBlocked({ type: 'response', id: req.id, ok: false, error });
  } finally {
    clearTimeout(timer);
    endSensitive?.();
  }
}

// ---------------------------------------------------------------------------
// Connection management.

let port: chrome.runtime.Port | null = null;
let retryMs = 1_000;
let started = false;

function setBadge(connected: boolean) {
  try {
    void chrome.action.setBadgeText({ text: connected ? 'ON' : '' });
    // The brand's dark coral: white badge text stays readable on it.
    void chrome.action.setBadgeBackgroundColor({ color: '#c2412a' });
    void chrome.action.setTitle({
      title: connected ? 'Hexactra AI — remote control connected' : 'Hexactra AI',
    });
  } catch {
    // Badge APIs are cosmetic.
  }
}

function connect() {
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (e) {
    console.warn('Hexactra: native host unavailable', e);
    scheduleReconnect();
    return;
  }
  const p = port;
  p.onMessage.addListener((msg: unknown) => {
    retryMs = 1_000;
    const m = msg as { type?: string };
    if (m?.type === 'request') {
      // A run has begun: an extension update waits for the next browser start (#1255).
      disarmUpdate();
      void handleRequest(msg as BridgeRequest).then((resp) => {
        try {
          p.postMessage(resp);
        } catch (e) {
          console.warn('Hexactra: failed to send response', e);
        }
      });
    } else if (m?.type === 'ping') {
      p.postMessage({ type: 'pong' });
    } else if (m?.type === 'shutdown') {
      // The host agent is closing this browser: close every window so
      // Chromium exits normally and flushes cookies and site storage.
      void closeAllWindows();
    } else if (m?.type === 'session_closed') {
      // The session ended (#1142): it owns no tab any more.
      const session = readSessionId((msg as { session_id?: unknown }).session_id);
      // Its downloads are cancelled, removed and forgotten (#1144).
      if (session !== undefined) void downloadsSessionClosed(session).then(() => sessionClosed(session));
    } else if (m?.type === 'check_update') {
      void checkUpdate((u) => p.postMessage(u));
    } else if (m?.type === 'check_signin') {
      void reportSignin((s) => p.postMessage(s));
    } else if (m?.type === 'agent_connected') {
      setBadge(true);
      // Extension start, or the agent (re)started: report the sign-in now.
      void reportSignin((s) => p.postMessage(s));
    } else if (m?.type === 'agent_disconnected') {
      setBadge(false);
    }
  });
  p.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message;
    if (err) console.info('Hexactra: native host disconnected:', err);
    port = null;
    setBadge(false);
    scheduleReconnect();
  });
  p.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version });
}

/** Close every window; Chromium then exits normally. */
export async function closeAllWindows(): Promise<number> {
  const windows = await chrome.windows.getAll();
  await Promise.all(windows.map((w) => (w.id === undefined ? undefined : chrome.windows.remove(w.id).catch(() => undefined))));
  return windows.length;
}

function scheduleReconnect() {
  const wait = retryMs;
  retryMs = Math.min(retryMs * 2, 30_000);
  setTimeout(connect, wait);
}

/** Start the remote-control bridge once per service-worker lifetime. */
export function startRemoteBridge() {
  if (started) return;
  started = true;
  // Which session owns which tab (#1142). Registered now, synchronously, so
  // a tab event that wakes the service worker is delivered.
  startSessionTabs();
  // Download capture (#1144): the same, for a download that wakes the worker.
  startDownloads();
  // An extension update right after the agent started the browser (#1255).
  startUpdateWatch();
  // A page on accounts.google.com finished loading: the person may have
  // just signed in or out, so check at once (E48.4's success detection).
  try {
    chrome.tabs.onUpdated.addListener((_id, info, tab) => {
      if (info.status === 'complete' && port && isGoogleAccountsUrl(tab.url)) {
        const p = port;
        void reportSignin((s) => p.postMessage(s));
      }
    });
  } catch (e) {
    console.warn('Hexactra: cannot watch sign-in pages', e);
  }
  connect();
}
