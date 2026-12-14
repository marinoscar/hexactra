// Sign-in through the node's own keyboard and mouse (E59.13, #1321).
//
// On a node with a desktop the host agent types a saved login and clicks the sign-in page's controls with OS-level input (`xdotool` on
// the node's X display), with this extension's debugger detached from the tab (cdp.ts, `hold`). The extension's part is small and never
// uses the debugger: it says where an element is on the screen, confirms that the agent's real pointer reached it, and checks, before
// every key, that the tab is still on the origin the value was released for, in front, and that the field still has the focus. It never
// types or clicks anything itself on this path.
//
// The page functions below run in the extension's isolated world through `chrome.scripting` (the page cannot see them, and they read
// no value: flags and positions only).

/** Where the page says it is on the screen, in its own units (CSS pixels for the inner size, the screen's for the window). */
export interface PageGeometry {
  /** innerWidth, innerHeight (CSS px of the page, page zoom applied). */
  iw: number;
  ih: number;
  /** devicePixelRatio: device px per CSS px (page zoom times the screen's scale). */
  dpr: number;
  /** screenX, screenY, outerWidth, outerHeight (the window, in the screen's DIPs). */
  sx: number;
  sy: number;
  ow: number;
  oh: number;
  /** The element is in a frame of the page (its pointer events do not reach the top window's listener). */
  frame?: boolean;
}

/**
 * The last trusted pointer event the page got since the target was armed: where it was in the page (client CSS px) and on the screen
 * (`screenX`/`screenY`, the screen's DIPs). One event holds both, so the viewport's origin on the screen follows from it exactly, whichever
 * event of the pointer's path it is (E59.15, #1327).
 */
export interface LastPointer {
  cx: number;
  cy: number;
  sx: number;
  sy: number;
}

/**
 * The screen position, in the X display's pixels, of a point in the tab's viewport (CSS px), from the window's geometry: the window's
 * corner, the browser's own bars above the page (outer height minus the page's height), a side border when there is one, page zoom and
 * the screen's scale. A first guess: the agent moves the pointer there, then learns the exact offset from where the page saw it land
 * (`viewportOrigin`).
 */
export function screenPoint(p: { x: number; y: number }, g: PageGeometry, zoom = 1): { x: number; y: number } {
  const z = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
  const scale = g.dpr > 0 && Number.isFinite(g.dpr) ? g.dpr / z : 1;
  const side = Math.max(0, (g.ow - g.iw * z) / 2);
  const above = Math.max(0, g.oh - g.ih * z - side);
  return { x: Math.round((g.sx + side + p.x * z) * scale), y: Math.round((g.sy + above + p.y * z) * scale) };
}

/**
 * X display pixels per screen DIP: the device pixel ratio without page zoom (1 on most nodes; 1.5 with a 150 % screen scale). A mouse
 * event's `screenX` times this is where the X pointer was.
 */
export function screenScale(g: PageGeometry, zoom = 1): number {
  const z = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
  return g.dpr > 0 && Number.isFinite(g.dpr) ? g.dpr / z : 1;
}

/**
 * The window's geometry as one key: an offset learned for the window (where its viewport starts on the screen) holds while this is the
 * same. A moved or resized window, a bar shown or hidden above the page (an infobar, the bookmarks bar) and a zoom change it.
 */
export function geometryKey(windowId: number, g: PageGeometry): string {
  return [windowId, g.sx, g.sy, g.ow, g.oh, g.iw, g.ih, g.dpr].join(':');
}

/**
 * Where the viewport's top-left corner is on the X screen (in its pixels), from one trusted pointer event: the event's screen position
 * (`screenX * scale`) minus its client position (`clientX * dpr`). Exact whatever the bars, borders, window position and zoom.
 */
export function viewportOrigin(seen: LastPointer, scale: number, dpr: number): { x: number; y: number } {
  const s = scale > 0 && Number.isFinite(scale) ? scale : 1;
  const d = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
  return { x: seen.sx * s - seen.cx * d, y: seen.sy * s - seen.cy * d };
}

/**
 * Arm the check that the agent's real pointer reached the target, and report the page's geometry. Remembers the target (a selector, or a
 * point for a click by position) in the isolated world, with the last trusted `mousemove`/`mousedown` the top window sees from now on
 * (its innermost target, its client and screen position: nothing else). Self-contained: Chrome serialises it into the page.
 */
export function pageOsArm(selector: string | null, x: number, y: number) {
  const g = globalThis as unknown as Record<string, unknown>;
  const hxq = (s: string) => (s.includes('>>>') ? ((g.__hexactraDeep as ((s: string) => Element | null) | undefined)?.(s) ?? null) : document.querySelector(s));
  const el = selector ? hxq(selector) : null;
  if (selector && !el) return { __error: `no element matches ${selector}` };
  g.__hexactraOs = { selector, x, y, last: null };
  if (!g.__hexactraOsListening) {
    g.__hexactraOsListening = true;
    const record = (e: MouseEvent) => {
      if (!e.isTrusted) return;
      const st = g.__hexactraOs as { last: unknown } | undefined;
      if (!st) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      st.last = { t: (path[0] as EventTarget | undefined) ?? e.target, cx: e.clientX, cy: e.clientY, sx: e.screenX, sy: e.screenY };
    };
    window.addEventListener('mousemove', record, { capture: true, passive: true });
    window.addEventListener('mousedown', record, { capture: true, passive: true });
  }
  const frame = Boolean(el && el.ownerDocument !== document);
  return { iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, sx: screenX, sy: screenY, ow: outerWidth, oh: outerHeight, ...(frame ? { frame } : {}) };
}

/**
 * Whether the last trusted pointer event since `pageOsArm` landed on the target (the element, inside it (also inside its open shadow
 * roots: a web component's button), or its label; for a point, within 3 px of it), and where the page saw it. Flags and positions only.
 * Self-contained.
 */
export function pageOsCheck(selector: string | null) {
  const g = globalThis as unknown as Record<string, unknown>;
  type Last = { t: EventTarget | null; cx: number; cy: number; sx: number; sy: number };
  const st = g.__hexactraOs as { selector: string | null; x: number; y: number; last: Last | null } | undefined;
  if (!st) return { armed: false, hovered: false, last: null };
  const last = st.last;
  let hovered = false;
  if (last) {
    const sel = selector ?? st.selector;
    if (sel) {
      const el = sel.includes('>>>') ? ((g.__hexactraDeep as ((s: string) => Element | null) | undefined)?.(sel) ?? null) : document.querySelector(sel);
      const t = last.t instanceof Node ? last.t : null;
      // `contains` stops at a shadow root: climb through each root to its host.
      const inside = (node: Node | null, outer: Element): boolean => {
        for (let n: Node | null = node; n; n = n.parentNode ?? (n instanceof ShadowRoot ? n.host : null)) if (n === outer) return true;
        return false;
      };
      const tEl = t instanceof Element ? t : (t?.parentElement ?? null);
      const label = tEl ? (tEl.closest('label') as HTMLLabelElement | null) : null;
      hovered = Boolean(el && t && (inside(t, el) || (label && (label.control === el || label.contains(el)))));
    } else {
      hovered = Math.abs(last.cx - st.x) <= 3 && Math.abs(last.cy - st.y) <= 3;
    }
  }
  return { armed: true, hovered, last: last ? { cx: last.cx, cy: last.cy, sx: last.sx, sy: last.sy } : null };
}

/** Forget the armed target (the end of an OS step). Self-contained. */
export function pageOsDisarm() {
  (globalThis as unknown as Record<string, unknown>).__hexactraOs = undefined;
  return { disarmed: true };
}

/**
 * Give the field the keyboard focus by script, once (E61.20, #1487): only when two real clicks did not (a dialog's focus trap that takes
 * the focus back on every pointer press). The node still types every key with its own keyboard, each after the focus check. No key, no
 * value read: `{ found, focused }` only. A deep selector (`host >>> inner`) is resolved by the helper `installDeepQuery` put in the frame.
 * Self-contained.
 */
export function pageOsFocus(selector: string) {
  const hxq = (s: string) => (s.includes('>>>') ? ((globalThis as unknown as Record<string, ((s: string) => Element | null) | undefined>).__hexactraDeep?.(s) ?? null) : document.querySelector(s));
  const el = hxq(selector) as HTMLElement | null;
  if (!el || typeof el.focus !== 'function') return { found: false, focused: false };
  el.focus({ preventScroll: true });
  let a: Element | null = document.activeElement;
  for (let i = 0; i < 32 && a?.shadowRoot?.activeElement; i += 1) a = a.shadowRoot.activeElement;
  return { found: true, focused: a === el };
}
