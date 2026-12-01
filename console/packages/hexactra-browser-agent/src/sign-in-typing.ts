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
