// Stay signed in (E58.9, #1223): when the agent signs in with a saved login, it ticks the page's own "Keep me signed in", "Remember me" or
// "Trust this device" box, so the next run on this persistent profile starts signed in. A real, trusted click through `act` (a step of the
// trace); nothing else on the page is touched, and a box already ticked is left as it is.
import { ACTION_TIMEOUT_MS } from './browser-port';
import { act } from './act';
import type { BrowserContext } from './context';
import { COVER_SELECTOR, signInCoverScript, STAY_CONFIRM_SELECTOR, STAY_SELECTOR, STAY_SIGNED_IN, stayClickedScript, stayConfirmScript, stayScript } from './stay-script';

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
export async function confirmStaySignedIn(ctx: BrowserContext, opts: { relaxed?: boolean } = {}): Promise<boolean> {
  const sleep = (ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));
  try {
    for (let waited = 0; waited <= STAY_CONFIRM_WAIT_MS; waited += STAY_CONFIRM_POLL_MS) {
      const op = await ctx.ext.browser.act({ type: 'evaluate', script: stayConfirmScript(opts.relaxed === true), await_promise: false }, ACTION_TIMEOUT_MS);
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

/** The words a selector of a "keep me signed in" box often has (`#keepMeIn`, `#rememberMe`, `stay-signed-in`). */
const STAY_SELECTOR_WORDS = /keep|remember|stay|trust|persist/i;

/**
 * Whether a click the model asked for (or a plan step) may have ticked a "keep me signed in" box (E58.28, #1287), from what is known
 * without asking the page: the selector's words, what `elements` called it, or a script click under a dialog. Harness selectors
 * (`[data-hexactra-…]`) never: the harness confirms its own ticks.
 */
export function mayTickStayBox(ctx: BrowserContext, selector: string, result: Record<string, unknown>): boolean {
  if (selector.includes('data-hexactra-')) return false;
  const label = ctx.ext.state.labels.get(selector)?.label ?? '';
  return STAY_SELECTOR_WORDS.test(selector) || STAY_SIGNED_IN.test(label) || (result.why === 'covered' && /modal|dialog/i.test(String(result.top ?? '')));
}

/**
 * After any click that ticked a "keep me signed in" box (E58.28, #1287), whoever asked for it: the same two-second look for its
 * confirmation dialog as after the harness's own tick, and a real click on its confirming button ("Got it"; never "Cancel"). Here the open
 * dialogs were not marked before the click, so only a dialog about staying signed in is confirmed. Returns the model's note ('' when
 * nothing was confirmed). Never throws.
 */
export async function afterStayClick(ctx: BrowserContext, selector: string): Promise<string> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: stayClickedScript(selector), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { stay?: unknown } | null | undefined) : null;
    if (!v || v.stay !== true) return '';
    return (await confirmStaySignedIn(ctx, { relaxed: true })) ? ' The box opened a "keep me signed in" dialog, and the run confirmed it (a real click on its confirming button).' : '';
  } catch {
    return '';
  }
}

/** How long a dialog that was confirmed or closed is given to go away before the sign-in is looked at again. */
export const COVER_SETTLE_MS = 300;
/** How many dialogs over Sign in are confirmed or closed before the run gives up and tells the model. */
export const COVER_MAX_TRIES = 3;

/** What the model reads when a dialog over Sign in could not be cleared (E58.28): nothing was typed or submitted. */
export function coveredText(title: string): string {
  return `A dialog covers Sign in: ${title || 'a dialog'}. Nothing was typed or submitted. Look at the page and close or answer the dialog (never "Accept" or "Open"), then sign in again.`;
}

/**
 * Never submit a sign-in under a dialog (E58.28, #1287). Before a sign-in is typed and submitted, the page's own hit test at the control
 * that submits it says whether a dialog covers it. The "keep me signed in" dialog our tick opened is confirmed; any other dialog is closed
 * with its own close control (real clicks, steps of the trace). Returns `{ ok: true }` when Sign in is clear (or the page cannot be
 * asked), or `{ ok: false, title }` when a dialog still covers it. Never throws.
 */
export async function clearSignInCover(ctx: BrowserContext, fieldSelector: string): Promise<{ ok: true } | { ok: false; title: string }> {
  const sleep = (ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));
  let title = '';
  for (let i = 0; i <= COVER_MAX_TRIES; i += 1) {
    type Cover = { covered?: unknown; act?: unknown; title?: unknown };
    const v = await ctx.ext.browser
      .act({ type: 'evaluate', script: signInCoverScript(fieldSelector), await_promise: false }, ACTION_TIMEOUT_MS)
      .then((op) => (op.state === 'succeeded' ? ((op.result?.value as Cover | null | undefined) ?? null) : null))
      .catch(() => null);
    if (!v || v.covered !== true) return { ok: true };
    title = typeof v.title === 'string' ? v.title.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (i === COVER_MAX_TRIES || (v.act !== 'confirm' && v.act !== 'close') || ctx.state.stop) break;
    const reason = v.act === 'confirm' ? 'confirm "keep me signed in" in the dialog that covers Sign in' : 'close the dialog that covers Sign in';
    const out = await act(ctx, { type: 'click', selector: COVER_SELECTOR }, reason);
    if (!out.startsWith('ok')) break;
    await sleep(COVER_SETTLE_MS);
  }
  return { ok: false, title };
}

/** Whether a field is part of a sign-in, from what is known without asking the page (E58.28): its type as `elements` read it, or its selector. */
export function signInField(ctx: BrowserContext, selector: string): boolean {
  const facts = ctx.ext.state.labels.get(selector);
  return facts?.inputType === 'password' || facts?.inputType === 'email' || /pass|user|login|logon|sign.?in|e-?mail|member|account/i.test(selector);
}
