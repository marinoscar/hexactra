// Stay signed in (E58.9, #1223): when the agent signs in with a saved login, it ticks the page's own "Keep me signed in", "Remember me" or
// "Trust this device" box, so the next run on this persistent profile starts signed in. A real, trusted click through `act` (a step of the
// trace); nothing else on the page is touched, and a box already ticked is left as it is.
import { ACTION_TIMEOUT_MS } from './browser-port';
import { act } from './act';
import type { BrowserContext } from './context';

/** The words of a box that keeps a sign-in (any case). */
export const STAY_SIGNED_IN = /keep me (signed|logged) ?in|stay (signed|logged) ?in|remember me|remember (this|my) (device|computer|browser)|trust this (device|computer|browser)|don.t ask (again )?on this (device|computer|browser)/i;

/**
 * The page script that finds an unticked box with those words (its label, its `aria-label`, or the text around it) and marks the element a
 * click should land on (the box, or its label when the box itself is hidden, as styled boxes are) with `data-hexactra-stay`. Returns
 * `{ found: true }` or `{ found: false }`; no page text leaves the page. The marker comment lets a test fabric recognise it.
 */
export function stayScript(): string {
  return `/* hexactra:stay-signed-in */(() => {
  const words = ${STAY_SIGNED_IN.toString()};
  for (const old of document.querySelectorAll('[data-hexactra-stay]')) old.removeAttribute('data-hexactra-stay');
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const textOf = (el) => (el ? (el.innerText || el.textContent || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  const boxes = [...document.querySelectorAll('input[type=checkbox]'), ...document.querySelectorAll('[role=checkbox]')];
  for (const box of boxes) {
    const ticked = box.tagName === 'INPUT' ? box.checked : box.getAttribute('aria-checked') === 'true';
    if (ticked || box.disabled) continue;
    const label = (box.id && document.querySelector('label[for="' + CSS.escape(box.id) + '"]')) || box.closest('label');
    const named = [box.getAttribute('aria-label') || '', textOf(label), textOf(box.parentElement), textOf(box.parentElement && box.parentElement.parentElement)];
    if (!named.some((t) => t.length <= 200 && words.test(t))) continue;
    const target = shown(box) ? box : shown(label) ? label : null;
    if (!target) continue;
    target.setAttribute('data-hexactra-stay', '1');
    return { found: true };
  }
  return { found: false };
})()`;
}

/** The selector `stayScript` marks. */
export const STAY_SELECTOR = '[data-hexactra-stay="1"]';

/** Tick the page's "keep me signed in" box when it has an unticked one (E58.9). Returns whether it clicked. Never throws. */
export async function tickStaySignedIn(ctx: BrowserContext): Promise<boolean> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: stayScript(), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { found?: unknown } | null | undefined) : null;
    if (!v || v.found !== true) return false;
    const out = await act(ctx, { type: 'click', selector: STAY_SELECTOR }, 'keep the owner signed in on this browser');
    return out.startsWith('ok');
  } catch {
    return false;
  }
}
