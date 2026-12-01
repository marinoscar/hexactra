// A sign-in the owner gives on a `credentials` card with "Save this login" ticked (the default) is saved on entry (E58.23, the owner's
// decision; it replaces the E37.16 wait for the sign-in to work): as soon as the fabric types the password the owner submitted, it sends it
// to the owner's store for the exact origin the browser reports. A login of that origin and username is updated; a later card for the same
// site updates it again. Unticked: nothing is saved or updated, and no card is offered for it later.
//
// The card says so (`saveOffer`, server-set from the browser's page, never from the model). The save is the fabric's (it holds the
// password the owner typed); nothing here sees it. A save that fails leaves the sign-in as it was: a step and the card say why, and the
// owner is told once.
import { currentUrl } from '@marinoscar/hexactra-browser-agent/page';

import { saveOfferOf } from '../../questions/questions.contract';
import type { SaveSignInResult } from '../../secrets/save-login.service';
import type { HostContext } from './context';
import type { SignInMemory } from './run-memory';
import { originOf, persistSavedSecrets } from './tools/secrets-support';

/** The step's action name: not a tool the model has, a step the runner records. */
export const SAVE_SIGN_IN_STEP = 'save_sign_in';

/** What the owner chose on the sign-in card ("Save this login", ticked by default): null when the card offered no choice. */
async function cardChoice(ctx: HostContext, handoffId: string): Promise<Pick<SignInMemory, 'questionId' | 'card' | 'name'> | null> {
  const q = await ctx.ext.db.question.findFirst({ where: { handoffId, input: 'credentials', status: 'answered' }, select: { id: true, input: true, proposal: true, response: true } });
  if (!q || !saveOfferOf(q)) return null;
  const r = (q.response ?? {}) as { saveRequested?: unknown; saveName?: unknown };
  return { questionId: q.id, card: r.saveRequested === true ? 'ticked' : 'unticked', name: typeof r.saveName === 'string' ? r.saveName : null };
}

/**
 * The owner's own password was typed (the `secretTyped` hook): remember which sign-in and the page it was typed on, as the browser host
 * reports it (never the model's words), and what the owner chose for it on the card. Typed again for the same card, the choice stands.
 */
export async function signInTyped(ctx: HostContext, handoffId: string): Promise<void> {
  const sv = ctx.memory.saveLogin;
  if (!sv?.offerable?.includes(handoffId)) return;
  const prior = sv.signIn;
  if (prior?.handoffId === handoffId && (prior.settled || prior.card)) return;
  const origin = originOf(await currentUrl(ctx));
  if (!origin) return;
  let choice: Awaited<ReturnType<typeof cardChoice>> = null;
  try {
    choice = await cardChoice(ctx, handoffId);
  } catch (e) {
    ctx.ext.d.log.warn(`run ${ctx.run.id}: could not read the sign-in card's choice (${e instanceof Error ? e.name : 'error'})`);
  }
  // Decided on the card (E58.23): ticked, saved now; unticked, nothing. No "Save this login?" card is ever offered for it.
  sv.signIn = choice ? { handoffId, origin, offered: true, ...choice } : { handoffId, origin, offered: false };
  if (sv.signIn.card !== 'ticked') return;
  try {
    await saveNow(ctx, sv.signIn);
  } catch (e) {
    ctx.ext.d.log.warn(`run ${ctx.run.id}: could not save the sign-in (${e instanceof Error ? e.name : 'error'})`);
  }
}

const providerWords = (p: 'vault' | 'builtin') => (p === 'builtin' ? 'the built-in store' : 'Vault');

/** The step's words for a save's outcome: the site and the provider, never a name the owner typed, a username or a password. */
export function saveSignInSummary(r: SaveSignInResult): { ok: boolean; summary: string } {
  if (r.outcome === 'saved') return { ok: true, summary: `Saved the sign-in for ${r.site} to ${providerWords(r.provider)}` };
  if (r.outcome === 'card') return { ok: true, summary: `The name for the sign-in for ${r.site} is taken in ${providerWords(r.provider)}: offered it on a "Save this login?" card to choose another` };
  return { ok: false, summary: `Could not save the sign-in for ${r.site} to ${providerWords(r.provider)} (${reasonWords(r.reason)}); the next sign-in card saves it` };
}

/** Why a sign-in was not saved, in a few words (a code of `SaveLoginService.saveTicked`). */
function reasonWords(reason: string): string {
  switch (reason) {
    case 'too_late':
    case 'SAVE_TOO_LATE':
      return 'too late: the password is no longer held';
    case 'SAVE_UNAVAILABLE':
      return 'it could not be reached';
    case 'SAVE_RECONNECT':
      return 'Vault must be connected again';
    case 'SAVE_DISABLED':
      return 'saving is switched off, or the provider changed';
    case 'SAVE_REFUSED':
      return 'it refused the login';
    case 'not_https':
      return 'the sign-in page is not an https address';
    default:
      return 'it could not be saved';
  }
}

/** Saves the sign-in now, once (on entry): marked settled (and the memory written) before the call, so no job tries it twice. */
async function saveNow(ctx: HostContext, sign: SignInMemory): Promise<void> {
  const secrets = ctx.ext.d.secrets;
  if (!secrets || !sign.questionId) return;
  const started = Date.now();
  sign.settled = true;
  await persistSavedSecrets(ctx);
  const r = await secrets.saveSignIn(ctx.run.userId, { handoffId: sign.handoffId, origin: sign.origin, questionId: sign.questionId, name: sign.name ?? null, from: { runId: ctx.run.id, conversationId: ctx.run.conversationId } });
  if (r.outcome === 'failed' && r.reason === 'not_requested') return;
  const { ok, summary } = saveSignInSummary(r);
  await ctx.record('action', SAVE_SIGN_IN_STEP, { at: 'on_entry' }, ok, summary, started);
}
