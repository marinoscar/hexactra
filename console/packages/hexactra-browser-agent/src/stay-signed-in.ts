// Stay signed in (E58.9, #1223): when the agent signs in with a saved login, it ticks the page's own "Keep me signed in", "Remember me" or
// "Trust this device" box, so the next run on this persistent profile starts signed in. A real, trusted click through `act` (a step of the
// trace); nothing else on the page is touched, and a box already ticked is left as it is.
import { ACTION_TIMEOUT_MS } from './browser-port';
import { act } from './act';
import type { BrowserContext } from './context';
import { STAY_CONFIRM_SELECTOR, STAY_SELECTOR, stayConfirmScript, stayScript } from './stay-script';

export * from './stay-script';

/** Tick the page's "keep me signed in" box when it has an unticked one (E58.9). Returns whether it clicked. Never throws. */
export async function tickStaySignedIn(ctx: BrowserContext): Promise<boolean> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: stayScript(), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { found?: unknown } | null | undefined) : null;
    if (!v || v.found !== true) return false;
    const out = await act(ctx, { type: 'click', selector: STAY_SELECTOR }, 'keep the owner signed in on this browser');
    if (!out.startsWith('ok')) return false;
    await confirmStaySignedIn(ctx);
    return true;
  } catch {
    return false;
  }
}

/** How long a "keep me signed in" confirmation dialog is looked for after the tick, and how often (E58.22). */
export const STAY_CONFIRM_WAIT_MS = 2_000;
export const STAY_CONFIRM_POLL_MS = 250;

/**
 * The dialog some sites open after the box is ticked ("Heads up... Cancel / Got it", E58.22, #1264): its confirming button gets a real
 * click (a step of the trace), never "Cancel". Looked for for two seconds after the tick; nothing happens when no such dialog opens.
 * Returns whether it confirmed one. Never throws.
 */
export async function confirmStaySignedIn(ctx: BrowserContext): Promise<boolean> {
  const sleep = (ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));
  try {
    for (let waited = 0; waited <= STAY_CONFIRM_WAIT_MS; waited += STAY_CONFIRM_POLL_MS) {
      const op = await ctx.ext.browser.act({ type: 'evaluate', script: stayConfirmScript(), await_promise: false }, ACTION_TIMEOUT_MS);
      const v = op.state === 'succeeded' ? (op.result?.value as { found?: unknown } | null | undefined) : null;
      if (v && v.found === true) {
        const out = await act(ctx, { type: 'click', selector: STAY_CONFIRM_SELECTOR }, 'confirm "keep me signed in" in the dialog it opened');
        return out.startsWith('ok');
      }
      if (op.state !== 'succeeded' || ctx.ports.control.requested || ctx.ports.control.pauseRequested) return false;
      await sleep(STAY_CONFIRM_POLL_MS);
    }
  } catch {
    // Nothing to confirm.
  }
  return false;
}
