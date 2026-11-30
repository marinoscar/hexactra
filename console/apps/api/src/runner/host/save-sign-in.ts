// "Save this sign-in" ticked on the sign-in card itself (E37.16): the owner decided on the `credentials` card, so the runner saves the
// sign-in as soon as it works, with no second card, and never offers a "Save this login?" card for it afterwards.
//
// The decision is read from the owner's own answer to that card (`response.saveRequested`, set only on a card the server offered the
// choice on and only from the signed-in web or Android app), never from the model or a page. Success is the existing probe: the page no
// longer shows a visible password field. The save is the fabric's (it still holds the password the owner typed); nothing here sees it.
import type { ObserverPort, ToolCallObservation } from '@marinoscar/hexactra-agent';
import { currentUrl } from '@marinoscar/hexactra-browser-agent/page';

import { maySaveSignInOn } from '../../questions/channels/channel-rules';
import { saveOfferOf } from '../../questions/questions.contract';
import type { SaveSignInResult } from '../../secrets/save-login.service';
import type { HostContext } from './context';
import type { SignInMemory } from './run-memory';
import { passwordFieldShown } from './tools/propose';
import { originOf, persistSavedSecrets } from './tools/secrets-support';

/** The step's action name: not a tool the model has, a step the runner records. */
export const SAVE_SIGN_IN_STEP = 'save_sign_in';

/** The tools that type the owner's own password: the sign-in is not checked on the call that typed it, only on the steps after it. */
const TYPES_THE_PASSWORD = new Set(['type_handoff_secret']);

/** What the owner chose on the sign-in card, from their answer; null when the card offered no choice or it was answered where none is shown. */
async function cardChoice(ctx: HostContext, handoffId: string): Promise<Pick<SignInMemory, 'questionId' | 'card' | 'name'> | null> {
  const q = await ctx.ext.db.question.findFirst({ where: { handoffId, input: 'credentials', status: 'answered' }, select: { id: true, input: true, proposal: true, response: true } });
  if (!q || !saveOfferOf(q)) return null;
  const r = (q.response ?? {}) as { channel?: unknown; saveRequested?: unknown; saveName?: unknown };
  // Answered in a client that cannot show the box (the CLI, the REST API): the separate card stays the way to save it.
  if (typeof r.channel !== 'string' || !maySaveSignInOn(r.channel)) return null;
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
  // Decided on the card (ticked or not): no "Save this login?" card is ever offered for it.
  sv.signIn = choice ? { handoffId, origin, offered: true, ...choice } : { handoffId, origin, offered: false };
}

function siteOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

const providerWords = (p: 'vault' | 'builtin') => (p === 'builtin' ? 'the built-in store' : 'Vault');

/** The step's words for a save's outcome: the site and the provider, never a name the owner typed, a username or a password. */
export function saveSignInSummary(r: SaveSignInResult): { ok: boolean; summary: string } {
  if (r.outcome === 'saved') return { ok: true, summary: `Saved the sign-in for ${r.site} to ${providerWords(r.provider)}` };
  if (r.outcome === 'card') return { ok: true, summary: `The name for the sign-in for ${r.site} is taken in ${providerWords(r.provider)}: offered it on a "Save this login?" card to choose another` };
  return { ok: false, summary: `Could not save the sign-in for ${r.site} to ${providerWords(r.provider)} (${reasonWords(r.reason)}); it will be offered at the next sign-in` };
}

/** Why a ticked sign-in was not saved, in a few words (a code of `SaveLoginService.saveTicked`). */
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

/** Saves the ticked sign-in now, once: marked settled (and the memory written) before the call, so no job tries it twice. */
async function saveNow(ctx: HostContext, sign: SignInMemory, at: 'after_sign_in' | 'run_end'): Promise<void> {
  const secrets = ctx.ext.d.secrets;
  if (!secrets || !sign.questionId) return;
  const started = Date.now();
  sign.settled = true;
  await persistSavedSecrets(ctx);
  const r = await secrets.saveSignIn(ctx.run.userId, { handoffId: sign.handoffId, origin: sign.origin, questionId: sign.questionId, name: sign.name ?? null, from: { runId: ctx.run.id, conversationId: ctx.run.conversationId } });
  if (r.outcome === 'failed' && r.reason === 'not_requested') return;
  const { ok, summary } = saveSignInSummary(r);
  await ctx.record('action', SAVE_SIGN_IN_STEP, { at }, ok, summary, started);
}

/** The ticked sign-in still waiting to be saved, if any. */
function pending(ctx: HostContext): SignInMemory | null {
  const sign = ctx.memory.saveLogin?.signIn;
  return sign && sign.card === 'ticked' && !sign.settled ? sign : null;
}

/**
 * After each step that follows the typed password (E37.16): once the page no longer shows a visible password field, the sign-in worked and
 * the ticked sign-in is saved at once. Never throws: a failure leaves the run as it was.
 */
export async function saveSignInIfDone(ctx: HostContext, tool: string): Promise<void> {
  const sign = pending(ctx);
  if (!sign || TYPES_THE_PASSWORD.has(tool)) return;
  try {
    if (await passwordFieldShown(ctx)) return;
    await saveNow(ctx, sign, 'after_sign_in');
  } catch (e) {
    ctx.ext.d.log.warn(`run ${ctx.run.id}: could not save the ticked sign-in (${e instanceof Error ? e.name : 'error'})`);
  }
}

/**
 * At the end of the run (E37.16): a ticked sign-in not saved yet is saved when the run succeeded and the page shows no password field;
 * otherwise nothing is saved and a step says so. Never throws.
 */
export async function settleSignInAtEnd(ctx: HostContext, to: 'succeeded' | 'failed' | 'cancelled'): Promise<void> {
  const sign = pending(ctx);
  if (!sign) return;
  const started = Date.now();
  try {
    if (to === 'succeeded' && !(await passwordFieldShown(ctx))) return await saveNow(ctx, sign, 'run_end');
    sign.settled = true;
    const why = to === 'succeeded' ? 'the page still asks for a password, so the sign-in did not work' : to === 'cancelled' ? 'the run was stopped before the sign-in was seen to work' : 'the run failed before the sign-in was seen to work';
    await ctx.record('action', SAVE_SIGN_IN_STEP, { at: 'run_end' }, false, `Did not save the sign-in for ${siteOf(sign.origin)}: ${why}`, started);
  } catch (e) {
    ctx.ext.d.log.warn(`run ${ctx.run.id}: could not settle the ticked sign-in at the end of the run (${e instanceof Error ? e.name : 'error'})`);
  }
}

/**
 * The observer that watches for the sign-in to work (E37.16), composed with the run's other observer (the Knowledge Graph's capture) when it
 * has one. Each runs whatever the other did.
 */
export function withSignInWatch(ctx: () => HostContext, other: ObserverPort | undefined): ObserverPort {
  return {
    ...(other?.beforeToolCall ? { beforeToolCall: (call) => other.beforeToolCall!(call) } : {}),
    toolCall: async (o: ToolCallObservation) => {
      try {
        await other?.toolCall(o);
      } finally {
        await saveSignInIfDone(ctx(), o.tool);
      }
    },
  };
}
