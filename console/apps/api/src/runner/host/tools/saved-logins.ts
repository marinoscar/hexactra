// The saved-login tools (E37.3, #592). The model passes a per-run reference from the lookup of the page it is on; the browser host reads the
// page's origin itself when it types and asks the owner's provider with it. A value never reaches this process, a step, the memory or the
// model: only names, masked usernames and origins do. Offered only when the run may use saved logins.
import { z } from 'zod';

import { FabricError } from '../../../fabric/fabric.client';
import { questionSpecSchema } from '../../../questions/questions.contract';
import { SecretsProviderError } from '../../../secrets/secrets-provider.port';
import { actionTarget, clip, defineRunnerTool, type RunnerTool } from '@marinoscar/hexactra-agent';
import { hostOf } from '@marinoscar/hexactra-browser-agent/policy';
import { currentUrl } from '@marinoscar/hexactra-browser-agent/page';
import { clearSignInBlocked, clearSignInCover, coveredText, fieldEmpty, noteSignInBlocked, registerSignInRetry, signInRetry, tickStaySignedIn, waitWhileBusy } from '@marinoscar/hexactra-browser-agent';
import {
  appendUsedSavedLogin,
  failureOf,
  loginKey,
  loginLabel,
  lookupOf,
  lookupText,
  MAX_CODE_TRIES,
  maskUsername,
  MISMATCH_LOG,
  mismatchPrompt,
  notPasswordPrompt,
  PASSWORD_ALREADY_TYPED,
  PASSWORD_FIELD_NOT_EMPTY,
  PASSWORD_OTHER_ORIGIN,
  passwordTyping,
  type LookedUpLogin,
  type SavedLoginFailure,
  type SavedLoginLookup,
} from '../../saved-logins';
import { reasonLine, reasonOfFailure, reasonOfLookup, type SignInReasonCode } from '../../sign-in-reason';
import type { HostContext } from '../context';
import { definitiveRefusal, loginOpts, noteFilledInput, originOf, persistSavedSecrets, refuseSaved, sl } from './secrets-support';

/** A saved login's first use in this run: `runs.used_saved_logins`, and (unattended) the confirmation before a commitment turns on. */
async function markUsed(ctx: HostContext, login: LookedUpLogin, lookup: SavedLoginLookup): Promise<void> {
  const next = appendUsedSavedLogin(ctx.ext.used.logins, { provider: lookup.provider, itemName: login.name, origin: lookup.origin, at: new Date() });
  if (next.length === ctx.ext.used.logins.length) return;
  const first = ctx.ext.used.logins.length === 0;
  ctx.ext.used.logins = next;
  await ctx.ext.db.run.updateMany({ where: { id: ctx.run.id }, data: { usedSavedLogins: next as never } });
  if (first && ctx.ext.unattended && (ctx.ext.run.task?.unattendedPayments ?? 'ask') !== 'allow') {
    ctx.memory.log.push('(This run signed in with a saved login and nobody is watching: the server asks the owner before a payment or another commitment.)');
  }
}
/**
 * A provider failure as an instruction (the table of `failureOf`). A mismatch ends the attempt and asks the owner with a
 * warning card; saved logins are off for the rest of the run. Anything that is not a provider or fabric error is rethrown.
 */
async function savedLoginFailure(ctx: HostContext, action: string, args: Record<string, unknown>, e: unknown, started: number, about?: { name: string; origin: string }): Promise<string> {
  let f: SavedLoginFailure;
  if (e instanceof SecretsProviderError) f = failureOf(e.code, e.retryAfterSeconds);
  else if (e instanceof FabricError) f = failureOf('unavailable');
  else throw e;
  if (f.outcome) await ctx.ext.d.secrets?.outcome(ctx.run.userId, { ok: false, code: f.outcome });
  // E58.15: the card says why no saved login was used (a provider down, switched off, ...), from this code.
  if (action === 'saved_logins' && e instanceof SecretsProviderError) sl(ctx).lookupFailed = reasonOfFailure(e.code);
  else if (action === 'saved_logins') sl(ctx).lookupFailed = 'provider_unavailable';
  await ctx.record('action', action, args, false, f.summary, started, undefined, { secret: true });
  if (f.askOwner) {
    // The password went nowhere: the owner is asked to sign in, and the login stays usable for a field that is one.
    const spec = questionSpecSchema.parse({ kind: 'login', input: 'takeover', prompt: notPasswordPrompt(hostOf(await currentUrl(ctx)), about?.name ?? 'saved login') });
    return (await ctx.askPerson(spec, started)) ? f.text : f.text.replace(' The owner has been asked to sign in.', ' Ask the owner: call request_human with kind "login", input "credentials".');
  }
  if (!f.warn) return f.text;
  sl(ctx).stopped = true;
  sl(ctx).attempt = null;
  ctx.memory.log.push(MISMATCH_LOG);
  await persistSavedSecrets(ctx);
  // `about.origin` is the site the login is saved for (the page it matched); the tab may be somewhere else now.
  const pageNow = await currentUrl(ctx);
  const spec = questionSpecSchema.parse({ kind: 'login', input: 'takeover', prompt: mismatchPrompt(hostOf(pageNow), about?.name ?? 'saved login', hostOf(about?.origin ?? null)) });
  return (await ctx.askPerson(spec, started)) ? `${f.text} The owner has been asked to look.` : f.text;
}
/** The page's lookup and a reference the owner may use now: exact, chosen when several match, on the page still on screen. */
async function usableLogin(ctx: HostContext, action: string, args: Record<string, unknown>, ref: string, started: number): Promise<{ login: LookedUpLogin; lookup: SavedLoginLookup } | string> {
  const spent = ctx.budgetStop();
      if (spent) return spent;
  const refuse = (text: string, summary: string) => refuseSaved(ctx, action, args, started, text, summary);
  if (sl(ctx).stopped) return refuse('Saved logins are switched off for the rest of this run, because a page was refused as the wrong site. Do not try another login. Tell the owner.', 'refused: saved logins are off for this run');
  const lookup = sl(ctx).lookup;
  if (!lookup) return refuse('Call saved_logins first, on the page you are signing in to.', 'refused: no lookup of this page yet');
  const login = lookup.logins.find((l) => l.ref === ref);
  if (!login) return refuse(`There is no saved login "${ref}". Call saved_logins again for this page and use a reference it gives.`, 'refused: unknown reference');
  const now = originOf(await currentUrl(ctx));
  if (now && now !== lookup.origin) return refuse('The page changed since saved_logins looked it up. Call saved_logins again for the page you are on.', 'refused: the page changed since the lookup');
  if (!login.exact) return refuse('That login is saved for a different address of this site. Ask the owner: call request_human with kind "login", input "credentials".', 'refused: saved for a different address of the site');
  if (lookup.ambiguous && lookup.chosen !== login.ref) {
    return refuse('Several logins are saved for this address, and the owner has not chosen one. Ask the owner with request_human (kind "login", input "choice"; the options are the references from saved_logins).', 'refused: the owner has not chosen between several logins');
  }
  return { login, lookup };
}

/**
 * Why the password may not be typed now, or null (E58.22, #1264). A typing cut off midway may have gone through: never again. Typed before:
 * only on the same origin, only into an empty field (the page reloaded, the site cleared it), at most `MAX_PASSWORD_TYPINGS` times a run.
 */
async function passwordRefusal(ctx: HostContext, attempt: NonNullable<ReturnType<typeof sl>['attempt']>, itemId: string, origin: string, selector: string): Promise<{ text: string; summary: string } | null> {
  if (attempt.password === 'typing') {
    return {
      text: "A previous attempt was cut off while typing this login's password, so it may already be typed. Look at the page: if you are signed in, carry on. If not, do not type it again: ask the owner to sign in with request_human, kind \"login\", input \"credentials\".",
      summary: 'refused: the password may already have been typed',
    };
  }
  const may = passwordTyping(sl(ctx), itemId, origin);
  if (may === 'limit') return { text: PASSWORD_ALREADY_TYPED, summary: 'refused: the password was already typed 3 times in this run' };
  if (may === 'other_origin') return { text: PASSWORD_OTHER_ORIGIN, summary: 'refused: the password was typed on another address in this run' };
  if (may === 'again' && (await fieldEmpty(ctx as never, selector)) !== true) return { text: PASSWORD_FIELD_NOT_EMPTY, summary: 'refused: the password field is not empty' };
  return null;
}

/**
 * How the fields were typed, for the step (E59.13, #1321): ` (input: os)` when the node typed them with its own keyboard (the browser's
 * debugger detached), ` (input: keys)` with trusted keys through the browser, ` (input: synthetic)` by script. '' when the fabric did not
 * say (an older node, the test fakes): the step reads as before. When the node fell back to the browser's keys, the reason's code follows
 * (#1369): ` (input: keys; not the node's keyboard and mouse: window_not_focused)`. A field the node focused by script first (#1487):
 * ` (input: os; focus by script)`.
 */
export function inputNote(methods: readonly string[]): string {
  const known = [...new Set(methods.filter((m) => m === 'os' || m === 'keys' || m === 'synthetic'))];
  // #1369: why the node's own keyboard was not used (`fallback:<code>`), so a sign-in a site stalls on says what to fix.
  const why = [...new Set(methods.filter((m) => m.startsWith('fallback:')).map((m) => m.slice('fallback:'.length)).filter((c) => /^[a-z_]{1,40}$/.test(c)))];
  if (!known.length) return '';
  // #1487: a field the node focused by script (a focus trap) before typing it with its own keyboard.
  const script = methods.includes('focus:script') ? '; focus by script' : '';
  return ` (input: ${known.join(', ')}${script}${why.length ? `; not the node's keyboard and mouse: ${why.join(', ')}` : ''})`;
}

/** Types the fields of a saved login through the browser host, each with its crash-safe phase. The fields typed, or the failure text. */
async function typeLogin(
  ctx: HostContext,
  args: Record<string, unknown>,
  started: number,
  login: LookedUpLogin,
  lookup: SavedLoginLookup,
  todo: ReadonlyArray<readonly ['username' | 'password', string | null]>,
  submit: boolean,
  methods: string[] = [],
): Promise<string[] | string> {
  const mem = sl(ctx);
  const key = loginKey(login.itemId, lookup.origin);
  const attempt = mem.attempt && mem.attempt.itemId === login.itemId ? mem.attempt : (mem.attempt = { ref: login.ref, itemId: login.itemId });
  const label = loginLabel(login.name, login.username);
  const done: string[] = [];
  for (const [i, [field, selector]] of todo.entries()) {
    // The phase is written before the keystrokes and the field is `typed` only after the fabric says so.
    attempt[field] = 'typing';
    await persistSavedSecrets(ctx);
    await ctx.note('note', 'saved_login_phase', `typing the ${field} of the saved login ${label}`);
    await ctx.setActivity('acting', { action: { type: 'type', selector, secret: '', submit }, target: actionTarget({ selector: selector! }, ctx.ext.state.marks.values()) });
    try {
      const typed = await ctx.ext.fabric.session.typeFromProvider(ctx.ext.fabric.sessionId(), { itemId: login.itemId, field, selector: selector!, purpose: 'login', clear: true, submit: submit && i === todo.length - 1, ...loginOpts(ctx) });
      if (typed?.method && !methods.includes(typed.method)) methods.push(typed.method);
      if (typed?.osFallback && !methods.includes(`fallback:${typed.osFallback}`)) methods.push(`fallback:${typed.osFallback}`);
      if (typed?.focusByScript && !methods.includes('focus:script')) methods.push('focus:script');
    } catch (e) {
      // A refusal is definitive: nothing was typed. A crash, a lost connection or a timeout is not: the field may be typed.
      if (definitiveRefusal(e)) attempt[field] = undefined;
      await persistSavedSecrets(ctx);
      return await savedLoginFailure(ctx, 'sign_in_with_saved_login', args, e, started, { name: login.name, origin: lookup.origin });
    } finally {
      await ctx.setActivity('thinking');
    }
    attempt[field] = 'typed';
    await noteFilledInput(ctx, selector!, field === 'password' ? 'Password' : 'Username');
    if (field === 'password') mem.passwordTyped = [...(mem.passwordTyped ?? []), key];
    await markUsed(ctx, login, lookup);
    await persistSavedSecrets(ctx);
    done.push(field);
  }
  return done;
}

/**
 * The harness's retype after it reloaded a sign-in that kept loading (E58.22): the same login, on the same exact origin (the page's origin
 * now, read from the browser), into the empty fields, without submitting (the retry clicks). The same rules as the model's call, and a step
 * of the trace. Null when typed, or the reason it was not (then the owner takes over).
 */
async function retypeLogin(ctx: HostContext, login: LookedUpLogin, lookup: SavedLoginLookup, usernameSelector: string | null, passwordSelector: string): Promise<string | null> {
  const started = Date.now();
  const args = { ref: login.ref, username_selector: usernameSelector, password_selector: passwordSelector, submit: false, retry: true };
  if (sl(ctx).stopped) return 'saved logins are off for this run';
  if (originOf(await currentUrl(ctx)) !== lookup.origin) {
    await refuseSaved(ctx, 'sign_in_with_saved_login', args, started, '', 'refused: the page is on another address after the reload');
    return 'the page is on another address after the reload';
  }
  const mem = sl(ctx);
  const attempt = mem.attempt && mem.attempt.itemId === login.itemId ? mem.attempt : (mem.attempt = { ref: login.ref, itemId: login.itemId });
  // A new attempt on the reloaded page: the username is typed again when it was typed by the call being retried.
  attempt.username = undefined;
  const refused = await passwordRefusal(ctx, attempt, login.itemId, lookup.origin, passwordSelector);
  if (refused) {
    await refuseSaved(ctx, 'sign_in_with_saved_login', args, started, refused.text, refused.summary);
    return refused.summary;
  }
  const todo = (
    [
      ['username', usernameSelector],
      ['password', passwordSelector],
    ] as const
  ).filter(([, selector]) => selector);
  const methods: string[] = [];
  const done = await typeLogin(ctx, args, started, login, lookup, todo, false, methods);
  if (typeof done === 'string') return 'the saved login could not be typed again';
  await ctx.ext.d.secrets?.outcome(ctx.run.userId, { ok: true });
  await ctx.record('action', 'sign_in_with_saved_login', args, true, `typed the saved login ${loginLabel(login.name, login.username)} again, after reloading the page that kept loading${inputNote(methods)}`, started, undefined, { secret: true });
  return null;
}

export const savedLoginTools = [
  defineRunnerTool({
    group: 'secrets',
    family: 'secrets',
    name: 'saved_logins',
    description:
      'List the logins the owner saved for the page now on screen: none, or `{ ref, name, username, exact, hasCode }` each. Only a login marked exact may be used. Call it first on a sign-in page. A username is not secret; passwords and codes are never shown.',
    parameters: z.object({}),
    execute: async (ctx: HostContext) => {
      const started = Date.now();
      const spent = ctx.budgetStop();
      if (spent) return spent;
      if (sl(ctx).stopped) return refuseSaved(ctx, 'saved_logins', {}, started, 'Saved logins are switched off for the rest of this run, because a page was refused as the wrong site. Do not try another login. Tell the owner.', 'refused: saved logins are off for this run');
      let found;
      try {
        found = await ctx.ext.fabric.session.secretsLookup(ctx.ext.fabric.sessionId(), 'login', loginOpts(ctx));
      } catch (e) {
        return await savedLoginFailure(ctx, 'saved_logins', {}, e, started);
      }
      await ctx.ext.d.secrets?.outcome(ctx.run.userId, { ok: true });
      const previous = sl(ctx).lookup;
      const lookup = lookupOf(sl(ctx), found);
      delete sl(ctx).lookupFailed;
      // E58.15: why nothing usable was found, on the server: several exact, none (and whether any login is open to the agent at all).
      const openCount = lookup.logins.length === 0 ? ((await ctx.ext.d.secrets?.openLoginCount?.(ctx.run.userId).catch(() => null)) ?? null) : null;
      const reason = reasonOfLookup(lookup, openCount);
      if (reason) lookup.reason = reason;
      // The owner's choice between several logins stands for this page for the rest of the run.
      if (previous?.chosen && previous.origin === lookup.origin && lookup.logins.some((l) => l.exact && l.ref === previous.chosen)) lookup.chosen = previous.chosen;
      // The model reads the lookup now; the run keeps it with the usernames masked (a username is not secret, but nothing needs it again).
      const text = `${lookupText(lookup)}${reasonLine(lookup.reason as SignInReasonCode | null)}`;
      sl(ctx).lookup = { ...lookup, logins: lookup.logins.map((l) => ({ ...l, username: l.username === null ? null : maskUsername(l.username) })) };
      // A new page, a new attempt; but a sign-in cut off on this very page (a crash, a retried job) keeps what it typed.
      if (!(previous && previous.origin === lookup.origin && sl(ctx).attempt && sl(ctx).attempt!.password !== 'typed')) sl(ctx).attempt = null;
      const exact = lookup.logins.filter((l) => l.exact).length;
      const n = lookup.logins.length;
      await ctx.record('action', 'saved_logins', {}, true, `looked up saved logins: ${n === 0 ? 'no match' : `${n} match${n === 1 ? '' : 'es'}${exact === n ? '' : `, ${exact} exact`}`}${lookup.reason ? ` (${lookup.reason.replace(/_/g, ' ')})` : ''}`, started);
      await persistSavedSecrets(ctx);
      return text;
    },
  }),
  defineRunnerTool({
    group: 'secrets',
    family: 'secrets',
    name: 'sign_in_with_saved_login',
    description:
      "Sign in with a login the owner saved, on the page now on screen: types its username and password into the fields you name with real keystrokes. You never see either. `ref` comes from saved_logins and must be marked exact. When the site asks for the username and the password on separate pages, pass one selector per call and null for the other. `submit` presses Enter after the last field typed. `password_selector` must name the password field itself (an input of type password): a saved password is not typed into any other field. A password is typed again only on the same address and only into an empty password field (the page reloaded, or the site cleared it), at most 3 times per run; if the site rejects it, ask the owner.",
    parameters: z.object({ ref: z.string().min(1).max(40), username_selector: z.string().max(2000).nullable(), password_selector: z.string().max(2000).nullable(), submit: z.boolean() }),
    execute: async (ctx: HostContext, { ref, username_selector, password_selector, submit }) => {
      const started = Date.now();
      const args = { ref, username_selector, password_selector, submit };
      if (!username_selector && !password_selector) return 'Give a username_selector, a password_selector or both.';
      const pre = await usableLogin(ctx, 'sign_in_with_saved_login', args, ref, started);
      if (typeof pre === 'string') return pre;
      const { login, lookup } = pre;
      const mem = sl(ctx);
      const attempt = mem.attempt && mem.attempt.itemId === login.itemId ? mem.attempt : (mem.attempt = { ref: login.ref, itemId: login.itemId });
      if (password_selector) {
        const again = passwordTyping(mem, login.itemId, lookup.origin) === 'again';
        const refused = await passwordRefusal(ctx, attempt, login.itemId, lookup.origin, password_selector);
        if (refused) return refuseSaved(ctx, 'sign_in_with_saved_login', args, started, refused.text, refused.summary);
        // E58.22: typing the password again (a reloaded page) types the username again too, when the model names its field.
        if (again) attempt.username = undefined;
      }
      const todo = (
        [
          ['username', username_selector],
          ['password', password_selector],
        ] as const
      ).filter(([field, selector]) => selector && !(field === 'username' && attempt.username === 'typed'));
      if (todo.length === 0) return 'The username was already typed on this page. Pass the password_selector to type the password.';
      const label = loginLabel(login.name, login.username);
      // E58.9: keep the owner signed in on this profile (the page's own "Keep me signed in" box), before the password is typed and submitted.
      const stayed = todo.some(([field]) => field === 'password') ? await tickStaySignedIn(ctx as never) : false;
      // E58.28: never submit a sign-in under a dialog. The "keep me signed in" dialog our tick opened is confirmed, any other one closed
      // with its own close control; one that cannot be cleared is reported to the model and nothing is typed.
      if (submit) {
        const cover = await clearSignInCover(ctx as never, (password_selector ?? username_selector)!);
        if (!cover.ok) {
          noteSignInBlocked(ctx as never, 'dialog', cover.title);
          await ctx.record('action', 'sign_in_with_saved_login', args, false, clip(`not typed: a dialog covers Sign in${cover.title ? ` (${cover.title})` : ''}`, 300), started);
          return coveredText(cover.title);
        }
      }
      const methods: string[] = [];
      const done = await typeLogin(ctx, args, started, login, lookup, todo, submit, methods);
      if (typeof done === 'string') return done;
      await ctx.ext.d.secrets?.outcome(ctx.run.userId, { ok: true });
      const typedPassword = done.includes('password');
      await ctx.record('action', 'sign_in_with_saved_login', args, true, `${typedPassword ? `signed in with the saved login ${label}` : `typed the username of the saved login ${label}`}${inputNote(methods)}`, started, undefined, { secret: true });
      // E58.9: a sign-in still loading after the submit is waited for here, not re-read by the model. E58.22: still loading after the wait,
      // the harness itself reloads, types the saved login again, ticks "keep me signed in" and clicks the sign-in button; then the owner.
      const retry =
        typedPassword && password_selector
          ? signInRetry(ctx as never, { passwordSelector: password_selector, retype: () => retypeLogin(ctx, login, lookup, done.includes('username') ? username_selector : null, password_selector) })
          : undefined;
      // E59.11 (#1317): without submit (the model clicks Sign in itself, as on att.com), the same retry is the harness's for this site: a page
      // there that keeps loading after any submit is retried in a fresh browser, then ends the run with `site_blocked_signin`; never a takeover.
      if (retry && !submit) registerSignInRetry(ctx as never, hostOf(lookup.origin), retry);
      const waited = submit ? await waitWhileBusy(ctx as never, retry ? { retry } : {}) : '';
      // E58.28: a saved login typed and checked whose Sign in kept loading was blocked by the page, not by its details (no credentials card).
      if (typedPassword && submit) {
        if (ctx.memory.stuckOnPage === true || /still loading after a retry/.test(waited)) noteSignInBlocked(ctx as never, 'loading');
        else clearSignInBlocked(ctx as never);
      }
      const kept = stayed ? ' Ticked the page\'s "keep me signed in" box.' : '';
      return typedPassword
        ? `Typed ${done.join(' and ')} of the saved login ${ref}${submit ? ' and submitted' : ''}.${kept} Check the page.${waited}`
        : `Typed the username of the saved login ${ref}${submit ? ' and submitted' : ''}.${kept} When the site shows the password field, call this again with password_selector (and null for username_selector).${waited}`;
    },
  }),
  defineRunnerTool({
    group: 'secrets',
    family: 'secrets',
    name: 'type_saved_code',
    description:
      'Type the one-time authenticator code of a saved login into the field you name, fresh at that moment; you never see it. Only for a login marked hasCode, and only when the page asks for an authenticator-app code (never a code sent by text message or email). `ref` comes from saved_logins and must be exact. `submit` presses Enter after typing.',
    parameters: z.object({ ref: z.string().min(1).max(40), selector: z.string().min(1).max(2000), submit: z.boolean() }),
    execute: async (ctx: HostContext, { ref, selector, submit }) => {
      const started = Date.now();
      const args = { ref, selector, submit };
      const pre = await usableLogin(ctx, 'type_saved_code', args, ref, started);
      if (typeof pre === 'string') return pre;
      const { login, lookup } = pre;
      if (!login.hasCode) {
        return refuseSaved(ctx, 'type_saved_code', args, started, 'That login has no authenticator code saved. Ask the owner for the code: call request_human with kind "code", input "secret", and type it with type_handoff_secret.', 'refused: the login has no code');
      }
      const mem = sl(ctx);
      const key = loginKey(login.itemId, lookup.origin);
      if ((mem.codes?.[key] ?? 0) >= MAX_CODE_TRIES) {
        return refuseSaved(ctx, 'type_saved_code', args, started, `A code from this login was already typed ${MAX_CODE_TRIES} times in this run. Do not try again: ask the owner.`, 'refused: too many codes typed in this run');
      }
      mem.codes = { ...(mem.codes ?? {}), [key]: (mem.codes?.[key] ?? 0) + 1 };
      const attempt = mem.attempt && mem.attempt.itemId === login.itemId ? mem.attempt : (mem.attempt = { ref: login.ref, itemId: login.itemId });
      attempt.code = 'typing';
      await persistSavedSecrets(ctx);
      await ctx.note('note', 'saved_login_phase', `typing the authenticator code of the saved login ${loginLabel(login.name, login.username)}`);
      await ctx.setActivity('acting', { action: { type: 'type', selector, secret: '', submit }, target: actionTarget({ selector }, ctx.ext.state.marks.values()) });
      try {
        await ctx.ext.fabric.session.typeCodeFromProvider(ctx.ext.fabric.sessionId(), { itemId: login.itemId, selector, clear: true, submit, ...loginOpts(ctx) });
      } catch (e) {
        if (definitiveRefusal(e)) attempt.code = undefined;
        await persistSavedSecrets(ctx);
        return await savedLoginFailure(ctx, 'type_saved_code', args, e, started, { name: login.name, origin: lookup.origin });
      } finally {
        await ctx.setActivity('thinking');
      }
      attempt.code = 'typed';
      await noteFilledInput(ctx, selector, 'Code');
      await markUsed(ctx, login, lookup);
      await persistSavedSecrets(ctx);
      await ctx.ext.d.secrets?.outcome(ctx.run.userId, { ok: true });
      await ctx.record('action', 'type_saved_code', args, true, `typed the authenticator code of the saved login ${loginLabel(login.name, login.username)}`, started, undefined, { secret: true });
      return `Typed the code${submit ? ' and submitted' : ''}. Check the page.`;
    },
  }),
] as unknown as RunnerTool<HostContext>[];
