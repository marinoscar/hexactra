// A click never unticks a checkbox the run itself ticked (E59.19, #1383). Owner run 85f8ad67: the agent ticked "Remember this device"
// before the text code and clicked it again after it, which unticks it, so the site kept asking for a code. Generic: any site, any box.
import { ACTION_TIMEOUT_MS } from './browser-port';
import type { BrowserContext } from './context';

/** At most this many ticked boxes are remembered for a run (newest last). */
const MAX_TICKED = 20;

/** The page script: is the selector's element a checkbox or switch (itself, its label's control, or the one box inside), and is it ticked. */
export function boxStateScript(selector: string): string {
  return `/* hexactra:box-state */(() => {
  let el = null;
  try { el = document.querySelector(${JSON.stringify(selector)}); } catch (e) { return null; }
  if (!el) return null;
  const isBox = (n) => n && ((n.tagName === 'INPUT' && n.type === 'checkbox') || ['checkbox', 'switch'].includes(n.getAttribute('role')));
  const box = isBox(el) ? el : (el.tagName === 'LABEL' && el.control) || (el.closest('label') && el.closest('label').control) || el.querySelector('input[type=checkbox], [role=checkbox], [role=switch]');
  if (!isBox(box)) return null;
  const checked = box.tagName === 'INPUT' ? box.checked === true : box.getAttribute('aria-checked') === 'true';
  return { checked };
})()`;
}

/** Whether a click on this selector is checked at all: a box observe_elements reported, or one the run ticked. Every other click is untouched. */
export function knownBox(ctx: BrowserContext, selector: string): boolean {
  if ((ctx.memory.ticked ?? []).includes(selector)) return true;
  const facts = ctx.ext.state.labels.get(selector);
  return facts?.inputType === 'checkbox' || facts?.role === 'checkbox' || facts?.role === 'switch';
}

/** The box's state in the page: true ticked, false not ticked, null not a box or not known. Never throws. */
export async function boxState(ctx: BrowserContext, selector: string): Promise<boolean | null> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: boxStateScript(selector), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { checked?: unknown } | null | undefined) : null;
    return v && typeof v.checked === 'boolean' ? v.checked : null;
  } catch {
    return null;
  }
}

/** Remember (or forget) that the run ticked this box. */
export function noteTicked(ctx: BrowserContext, selector: string, ticked: boolean): void {
  const rest = (ctx.memory.ticked ?? []).filter((s) => s !== selector);
  ctx.memory.ticked = ticked ? [...rest, selector].slice(-MAX_TICKED) : rest;
}

export const ALREADY_TICKED_TEXT =
  'Not clicked: this box is already ticked, and this run ticked it earlier; another click would untick it. Nothing is needed. To untick it on purpose, use click_mark or click_at on it.';
export const ALREADY_TICKED_SUMMARY = 'not clicked: the box is already ticked (this run ticked it earlier)';
