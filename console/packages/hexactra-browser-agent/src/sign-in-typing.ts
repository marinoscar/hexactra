// A sign-in that failed because of our typing is typed again, not asked again (E58.25, #1272). In the owner's run a `type` into the
// username field crashed, the agent improvised with click_at, key and type_keys, the field held the wrong text, the site said
// "incorrect" and the owner got three more sign-in cards. The extension now checks each sign-in field in the page (the username by
// value, the password by length; only a flag leaves the page) and retypes once before any submit; this file keeps, for the run, whether
// the sign-in since the last card was typed by such a checked `type`. When it was not, the next credentials card is refused once and
// the agent is told to type again.
import type { BrowserContext } from './context';

/** What the run knows about the typing of the sign-in the owner last gave (persisted with the memory; absent until a sign-in card). */
export interface SignInTypingMemory {
  /** Something since the last sign-in card was typed without the page's check: a failed `type`, `type_keys`, or a field that did not keep it. */
  unchecked: boolean;
  /** The selector whose checked typing failed (a later checked typing into it clears `unchecked`). */
  selector?: string | null;
  /** The card already refused once in this run for this reason: the next one is asked. */
  retold?: boolean;
}

/** What the model reads instead of a new sign-in card when the last sign-in was not typed with the check (E58.25). */
export const SIGN_IN_RETYPE_TEXT =
  'Not asked: the sign-in the owner gave was not typed with a checked type_text or type_handoff_secret since the last card (a typing failed, ' +
  'or type_keys was used), so the site\'s "incorrect" may be our typing, not the owner\'s sign-in. Type it again before asking: reload the ' +
  'sign-in page, then type the username with type_text (the field is checked) and the password with type_handoff_secret or ' +
  'sign_in_with_saved_login (a typed sign-in is saved as it is typed), then submit. Ask the person only if a checked typing is rejected.';

/** The trace's summary of that refusal. */
export const SIGN_IN_RETYPE_SUMMARY = 'Not asked again: the last sign-in was not typed with the check, so it is typed again first';

/** A sign-in card is being asked: what follows is the typing of this sign-in. */
export function signInCardAsked(ctx: BrowserContext): void {
  ctx.memory.signInTyping = { unchecked: false, selector: null, retold: ctx.memory.signInTyping?.retold ?? false };
}

/**
 * Whether a new sign-in card is refused (once per run) because the sign-in since the last card was not typed with the check. Writes the
 * trace step. Null: ask.
 */
export async function refuseSignInCard(ctx: BrowserContext): Promise<string | null> {
  const t = ctx.memory.signInTyping;
  if (!t?.unchecked || t.retold) return null;
  t.retold = true;
  ctx.state.seq += 1;
  await ctx.ports.store.appendStep({ seq: ctx.state.seq, kind: 'note', action: 'sign_in_retype', args: null, ok: true, summary: SIGN_IN_RETYPE_SUMMARY, durationMs: 0 });
  ctx.memory.log.push(`(${SIGN_IN_RETYPE_SUMMARY}.)`);
  return SIGN_IN_RETYPE_TEXT;
}

/** After a browser action: whether it leaves the sign-in typed without the page's check. Nothing before a sign-in card. */
export function noteSignInTyping(ctx: BrowserContext, type: string, action: Record<string, unknown>, ok: boolean, result: Record<string, unknown>): void {
  const t = ctx.memory.signInTyping;
  if (!t) return;
  const selector = typeof action.selector === 'string' ? action.selector : null;
  if (type === 'type_keys' && ok) {
    t.unchecked = true;
    t.selector = null;
  } else if (type === 'type' && (!ok || result.landed === false)) {
    t.unchecked = true;
    t.selector = selector;
  } else if (type === 'type' && ok && result.landed === true && t.unchecked && t.selector && t.selector === selector) {
    // The field whose typing failed now holds what was meant, checked in the page.
    t.unchecked = false;
    t.selector = null;
  }
}

/**
 * A saved login that was typed and checked, whose sign-in was then blocked by something on the page, not by its details (E58.28, #1287):
 * a dialog over Sign in that could not be cleared, or a Sign in that kept loading after the wait and the retry. Persisted with the memory.
 */
export interface SignInBlockedMemory {
  why: 'dialog' | 'loading';
  /** The dialog's name (at most 80 characters), for `dialog`. */
  title?: string;
  /** The credentials card was already refused once for it: the next one is asked. */
  told?: boolean;
  /** A later sign-in got past it: nothing blocks the sign-in now. */
  cleared?: boolean;
}

/** Remember that the saved login's sign-in was blocked by the page (E58.28). A later block replaces it; the refusal stays once a run. */
export function noteSignInBlocked(ctx: BrowserContext, why: SignInBlockedMemory['why'], title?: string): void {
  ctx.memory.signInBlocked = { why, ...(title ? { title: title.slice(0, 80) } : {}), told: ctx.memory.signInBlocked?.told ?? false, cleared: false };
}

/** The saved login signed in, or was typed again without a block: nothing blocks it now. The once-a-run refusal is kept. */
export function clearSignInBlocked(ctx: BrowserContext): void {
  if (ctx.memory.signInBlocked) ctx.memory.signInBlocked = { ...ctx.memory.signInBlocked, cleared: true };
}

/** The trace's summary of that refusal. */
export const SIGN_IN_BLOCKED_SUMMARY = 'Not asked for the sign-in: the saved login was typed and checked; the page blocked the sign-in';

/** What the model reads instead of a credentials card when the saved login was typed and the page blocked it (E58.28). */
export function signInBlockedText(b: SignInBlockedMemory): string {
  const what = b.why === 'dialog' ? `a dialog covered Sign in${b.title ? ` ("${b.title}")` : ''}` : 'Sign in kept loading after the wait and the retry';
  return (
    `Not asked: the saved login was typed and checked in the page, and the sign-in was blocked because ${what}, not because of the username or password. ` +
    'Do not ask the owner for them. ' +
    (b.why === 'dialog'
      ? 'Look at the page, close or answer the dialog (never "Accept" or "Open"), then sign in again with sign_in_with_saved_login. '
      : '') +
    // E59.11: the owner never takes over a sign-in the page blocked; the run says what blocked it.
    'If it still cannot be done, finish (success false) saying exactly what blocked the sign-in. Do not ask the owner to take over.'
  );
}

/**
 * Whether a credentials card is refused (once per run) because the saved login was typed and checked and the page blocked the sign-in
 * (E58.28). Writes the trace step. Null: ask.
 */
export async function refuseBlockedSignInCard(ctx: BrowserContext): Promise<string | null> {
  const b = ctx.memory.signInBlocked;
  if (!b || b.told || b.cleared) return null;
  b.told = true;
  ctx.state.seq += 1;
  await ctx.ports.store.appendStep({ seq: ctx.state.seq, kind: 'note', action: 'sign_in_blocked', args: null, ok: true, summary: SIGN_IN_BLOCKED_SUMMARY, durationMs: 0 });
  ctx.memory.log.push(`(${SIGN_IN_BLOCKED_SUMMARY}.)`);
  return signInBlockedText(b);
}
