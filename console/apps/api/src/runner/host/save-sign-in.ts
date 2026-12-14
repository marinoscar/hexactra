// A sign-in the owner gives on a `credentials` card is saved by default, on the server (E58.24, the owner's decision: "the minute the user is
// asked for it, it gets saved"): as soon as the fabric types the password the owner submitted, the runner sends it to the owner's store for
// the exact origin the browser reports. Only an explicit untick on the card (`saveRequested === false` in the answer) stops it. A card that
// showed no box, a client that cannot show one (the CLI, the API, a chat card) or a flag lost on the way all mean "save". A login of that
// origin and username is updated; a later card for the same site updates it again.
//
// Every typed sign-in of a card gets one step saying what happened (saved, updated, not saved and why): never silent. The save is the
// fabric's (it holds the password the owner typed); nothing here sees it. A save that fails leaves the sign-in as it was: a step and the card
// say why, and the owner is told once.
import { currentUrl } from '@marinoscar/hexactra-browser-agent/page';

import type { SaveSignInResult } from '../../secrets/save-login.service';
import type { HostContext } from './context';
import type { SignInMemory } from './run-memory';
import { originOf, persistSavedSecrets } from './tools/secrets-support';

/** The step's action name: not a tool the model has, a step the runner records. */
export const SAVE_SIGN_IN_STEP = 'save_sign_in';

/** The owner's answer to the sign-in card of `handoffId`: its id and whether they explicitly unticked "Save" (null: not a sign-in card). */
async function cardAnswer(ctx: HostContext, handoffId: string): Promise<Pick<SignInMemory, 'questionId' | 'card' | 'name'> | null> {
  const q = await ctx.ext.db.question.findFirst({ where: { handoffId, input: 'credentials', status: 'answered' }, select: { id: true, response: true } });
  if (!q) return null;
  const r = (q.response ?? {}) as { saveRequested?: unknown; saveName?: unknown };
  // Only an explicit `false` is an untick (E58.24): a missing flag, a card with no box or a client that shows none all mean "save".
  return { questionId: q.id, card: r.saveRequested === false ? 'unticked' : 'ticked', name: typeof r.saveName === 'string' ? r.saveName : null };
}

const providerWords = (p: 'vault' | 'builtin') => (p === 'builtin' ? 'the built-in store' : 'Vault');

/** The step when the owner unticked "Save" on the card. */
export const NOT_SAVED_UNTICKED = 'Not saved: you unticked Save';

/** The step's words for a save's outcome: the site and the provider, never a name the owner typed, a username or a password. */
export function saveSignInSummary(r: SaveSignInResult): { ok: boolean; summary: string } {
  if (r.outcome === 'saved') return { ok: true, summary: `Saved the sign-in for ${r.site} to ${providerWords(r.provider)}` };
  if (r.outcome === 'updated') return { ok: true, summary: `Updated the saved sign-in for ${r.site}` };
  if (r.outcome === 'card') return { ok: true, summary: `The name for the sign-in for ${r.site} is taken in ${providerWords(r.provider)}: offered it on a "Save this login?" card to choose another` };
  if (r.reason === 'not_requested') return { ok: true, summary: NOT_SAVED_UNTICKED };
  return { ok: false, summary: `Not saved: ${reasonWords(r.reason)} (the sign-in for ${r.site}, ${providerWords(r.provider)}); the next sign-in card saves it` };
}

/** Why a sign-in was not saved, in a few words (a code of `SaveLoginService.saveTicked`, or a `SaveUnavailableCode`). */
export function reasonWords(reason: string): string {
  switch (reason) {
    case 'too_late':
    case 'SAVE_TOO_LATE':
      return 'too late, the password is no longer held';
    case 'SAVE_UNAVAILABLE':
    case 'provider_unavailable':
      return 'the store could not be reached';
    case 'SAVE_RECONNECT':
    case 'vault_needs_reconnect':
      return 'Vault must be connected again';
    case 'SAVE_DISABLED':
      return 'saving is switched off, or the provider changed';
    case 'SAVE_REFUSED':
      return 'the store refused the login';
    case 'not_https':
      return 'the sign-in page is not an https address';
    case 'never_for_site':
      return 'you chose "Never for this site"';
    case 'kill_switch_off':
      return 'saving logins is switched off for this Hexactra';
    case 'not_connected':
      return 'no store to save to (connect Vault or choose the built-in store in Settings → Saved logins)';
    case 'vault_no_write_scope':
      return 'your Vault connection does not allow saving';
    case 'vault_no_save_feature':
      return 'your Vault is too old to save logins';
    case 'isolated':
      return 'a benchmark trial never saves a sign-in';
    case 'no_sign_in':
      return 'the sign-in had no username';
    default:
      return 'it could not be saved';
  }
}

/** A step that says the sign-in was not saved, and why (never silent, E58.24). */
async function notSaved(ctx: HostContext, sign: SignInMemory, reason: string): Promise<void> {
  sign.settled = true;
  await persistSavedSecrets(ctx);
  await ctx.record('action', SAVE_SIGN_IN_STEP, { at: 'on_entry' }, false, `Not saved: ${reasonWords(reason)}`, Date.now());
}

/**
 * The owner's own password was typed (the `secretTyped` hook): save it now, unless the owner unticked "Save" on its card. The page is the one
 * the browser host reports (never the model's words). Typed again for the same card, nothing more happens. One step on every sign-in.
 */
export async function signInTyped(ctx: HostContext, handoffId: string): Promise<void> {
  const secrets = ctx.ext.d.secrets;
  // No secrets module on this server (a test host, a deployment without it): nothing can be saved, and the run is as it was.
  if (!secrets) return;
  const sv = (ctx.memory.saveLogin ??= {});
  const prior = sv.signIn;
  if (prior?.handoffId === handoffId && prior.settled) return;
  let answer: Awaited<ReturnType<typeof cardAnswer>> = null;
  try {
    answer = await cardAnswer(ctx, handoffId);
  } catch (e) {
    ctx.ext.d.log.warn(`run ${ctx.run.id}: could not read the sign-in card's answer (${e instanceof Error ? e.name : 'error'})`);
  }
  // A secret handoff (a code, a password alone) is not a sign-in card: nothing to save.
  if (!answer) return;
  const pageUrl = await currentUrl(ctx).catch(() => null);
  const origin = originOf(pageUrl);
  sv.signIn = { handoffId, origin: origin ?? '', offered: false, ...answer };
  const sign = sv.signIn;
  try {
    if (sign.card === 'unticked') {
      sign.settled = true;
      await persistSavedSecrets(ctx);
      await ctx.record('action', SAVE_SIGN_IN_STEP, { at: 'on_entry' }, true, NOT_SAVED_UNTICKED, Date.now());
      return;
    }
    // The owner's provider cannot save (no store, the kill switch, a Vault without the write scope, a benchmark trial): the fabric was not
    // asked to keep the password, so nothing can be sent. Said in the step, with the reason.
    if (!sv.offerable?.includes(handoffId)) return await notSaved(ctx, sign, ctx.ext.flags.saveLoginWhy ?? 'not_connected');
    const why = (await secrets.offerWhyNot?.(ctx.run.userId, pageUrl)) ?? null;
    if (why || !origin) return await notSaved(ctx, sign, why ?? 'not_https');
    await saveNow(ctx, sign);
  } catch (e) {
    ctx.ext.d.log.warn(`run ${ctx.run.id}: could not save the sign-in (${e instanceof Error ? e.name : 'error'})`);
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
  sign.saved = r.outcome !== 'failed';
  await persistSavedSecrets(ctx);
  const { ok, summary } = saveSignInSummary(r);
  await ctx.record('action', SAVE_SIGN_IN_STEP, { at: 'on_entry' }, ok, summary, started);
}
