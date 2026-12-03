// The harness's own retry of a sign-in that kept loading (E58.22, #1264). After the busy wait (E58.9) on a sign-in's submit, the model is
// not asked to retry: the harness reloads the sign-in page, types the details again through the host (`retype`, the fabric types a saved
// login; the model never sees it), ticks "keep me signed in" again, and submits with a real, trusted click. That click waits again (`act`
// calls the busy wait), and a page still loading after it ends the run with `site_blocked_signin` (E59.11). Every action is a step of the
// trace, as any other.
import { ACTION_TIMEOUT_MS } from './browser-port';
import { act } from './act';
import type { BusyRetry } from './busy';
import type { BrowserContext } from './context';
import { currentUrl } from './page';
import { clearSignInCover, coveredText, tickStaySignedIn } from './stay-signed-in';
import { noteSignInBlocked } from './sign-in-typing';

/** How long the reloaded page is given to show the password field again, and how often it is looked for. */
export const RETRY_FIELD_WAIT_MS = 15_000;
export const RETRY_FIELD_POLL_MS = 1_000;

/**
 * The page script that says whether a field is empty: `{ empty: true | false }`, or `{ empty: null }` when there is no such field. Only the
 * length is compared to zero; the value never leaves the page. The marker lets a test fabric recognise it (a read, not an action).
 */
export function fieldEmptyScript(selector: string): string {
  return `/* hexactra:field-empty */(() => {
  let el = null;
  try { el = document.querySelector(${JSON.stringify(selector)}); } catch { el = null; }
  if (!el || typeof el.value !== 'string') return { empty: null };
  return { empty: el.value.length === 0 };
})()`;
}

/** Whether the field is empty now; null when it is not on the page or the page cannot be asked. Not an action. */
export async function fieldEmpty(ctx: BrowserContext, selector: string): Promise<boolean | null> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: fieldEmptyScript(selector), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { empty?: unknown } | null | undefined) : null;
    return v && typeof v.empty === 'boolean' ? v.empty : null;
  } catch {
    return null;
  }
}

/** The selector `submitControlScript` marks. */
export const SUBMIT_SELECTOR = '[data-hexactra-submit="1"]';

/**
 * The page script that finds the control that submits the password field's form: a visible, enabled submit button of that form (one named
 * "Sign in", "Log in", "Continue", "Next" or "Submit" first), or such a named button on the page when the field has no form. It marks it
 * with `data-hexactra-submit` for a real click and returns `{ found }`; no page text leaves the page.
 */
export function submitControlScript(passwordSelector: string): string {
  return `/* hexactra:submit-control */(() => {
  for (const old of document.querySelectorAll('[data-hexactra-submit]')) old.removeAttribute('data-hexactra-submit');
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const named = /^(sign ?in|log ?in|continue|next|submit)\\b/i;
  const textOf = (el) => ((el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent)) || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  let field = null;
  try { field = document.querySelector(${JSON.stringify(passwordSelector)}); } catch { field = null; }
  const form = field ? (field.form || field.closest('form')) : null;
  const usable = (b) => shown(b) && !b.disabled;
  const inForm = form ? [...form.querySelectorAll('button[type=submit], input[type=submit], button:not([type])')].filter(usable) : [];
  const pick = inForm.find((b) => named.test(textOf(b))) || inForm[0] || [...document.querySelectorAll('button, input[type=submit], [role=button]')].filter(usable).find((b) => named.test(textOf(b)));
  if (!pick) return { found: false };
  pick.setAttribute('data-hexactra-submit', '1');
  return { found: true };
})()`;
}

const sleepFor = (ctx: BrowserContext, ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

/**
 * The retry for `waitWhileBusy` (E58.22). `retype` types the details again into the empty fields (the host's own typing: a saved login
 * from the provider) without submitting, and returns null when it typed, or why it did not (then the owner takes over). Never throws.
 */
export function signInRetry(ctx: BrowserContext, opts: { passwordSelector: string; retype: () => Promise<string | null> }): BusyRetry {
  return async (at) => {
    // E59.11: the address that kept loading, read before the browser restarted (a restarted browser is on a blank tab).
    const url = at?.url ?? (await currentUrl(ctx));
    if (!url) return { submitted: false, text: '' };
    // 1. Reload: the same address again, a real navigation.
    const reloaded = await act(ctx, { type: 'navigate', url }, 'reload the sign-in page that kept loading');
    if (ctx.state.stop || reloaded.startsWith('Error')) return { submitted: false, text: '' };
    // 2. The password field again (the page may take a moment to draw it).
    let empty: boolean | null = null;
    for (let waited = 0; waited <= RETRY_FIELD_WAIT_MS; waited += RETRY_FIELD_POLL_MS) {
      empty = await fieldEmpty(ctx, opts.passwordSelector);
      if (empty !== null || ctx.ports.control.requested || ctx.ports.control.pauseRequested) break;
      await sleepFor(ctx, RETRY_FIELD_POLL_MS);
    }
    if (empty === null) return { submitted: true, how: 'no_form', text: 'After the reload the sign-in form is not on the page: look at the page now.' };
    // 3. Keep me signed in, as the first time; then the details, typed by the host.
    await tickStaySignedIn(ctx);
    const refused = await opts.retype();
    if (refused !== null) return { submitted: false, text: refused };
    // E58.28: never the same submit again under a dialog. One over Sign in is confirmed (our tick's) or closed first; else the model is told.
    const cover = await clearSignInCover(ctx, opts.passwordSelector);
    if (!cover.ok) {
      noteSignInBlocked(ctx, 'dialog', cover.title);
      return { submitted: true, how: 'covered', text: coveredText(cover.title) };
    }
    // 4. A real, trusted click on the form's submit control (Enter in the field when it has none). It waits again.
    const marked = await ctx.ext.browser.act({ type: 'evaluate', script: submitControlScript(opts.passwordSelector), await_promise: false }, ACTION_TIMEOUT_MS).catch(() => null);
    const found = marked?.state === 'succeeded' && (marked.result?.value as { found?: unknown } | null | undefined)?.found === true;
    const out = found ? await act(ctx, { type: 'click', selector: SUBMIT_SELECTOR }, 'submit the sign-in again') : await act(ctx, { type: 'press', key: 'Enter' }, 'submit the sign-in again');
    return { submitted: true, how: found ? 'clicked' : 'pressed', text: `It typed the saved login again and ${found ? 'clicked the sign-in button' : 'pressed Enter'}: ${out}` };
  };
}
