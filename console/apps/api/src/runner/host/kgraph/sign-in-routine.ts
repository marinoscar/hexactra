// Site sign-in routines, replayed (E59.1, #1292). For a run that uses the Knowledge Graph (`KgraphSignInRoutines.usesRoutines`: a saved task in
// learn or reuse, or a chat or one-off run with the everyday switch on; never a benchmark trial) and whose owner has an active routine, the
// browser toolset's `signInPage` hook says, after a navigation or a click, whether the page is the sign-in page of such a site. Then the
// turn ends there, and before the next model call (`betweenChunks`) the harness replays the routine: the package's `replaySignInRoutine`,
// with every action a tool of the run through `executeTool` (Stop and Pause first, the site and risk gates, intent recording, the step):
// `saved_logins` and `sign_in_with_saved_login` (the fabric types the saved login; it ticks and confirms "keep me signed in", clears a
// dialog over Sign in, waits on a busy page and retries once), `click` (a real, trusted click; banners), `type_email_code` (the code from the
// owner's mailbox, typed by the fabric) and `type_saved_code`. No model call. The model reads one line: signed in with the routine, or the
// step that did not match and why, and it carries on from the page as it is.
//
// One try per site per run. A failure here is caught, logged and handed to the model: it never fails the run.
import type { RunOutcome } from '@marinoscar/hexactra-agent';
import { routineFind, routineGone } from '@marinoscar/hexactra-browser-agent';
import { currentUrl } from '@marinoscar/hexactra-browser-agent/page';
import { harnessToolInvoker, watchCalls } from '@marinoscar/hexactra-kgraph/harness';
import { replayLine, replaySignInRoutine, type RoutineAction, type RoutineActResult, type SignInRoutine } from '@marinoscar/hexactra-kgraph/sign-in';

import { registrableDomain } from '../../../approvals/approval-match';
import type { ActiveRoutine } from '../../../kgraph/sign-in-routines.service';
import type { BuiltRun } from '../build-context';
import type { HostContext } from '../context';
import type { HostDeps } from '../deps';
import type { RunStart } from '../start';
import { sl } from '../tools/secrets-support';

/** What the run keeps about routines (in its memory, never a value): the sites tried in this run. */
export interface RoutineRunMemory {
  signInRoutines?: { tried: string[] };
}

/** The step kind and action of the trace line a replay leaves. */
export const ROUTINE_STEP_ACTION = 'sign_in_routine';

/** How long the sign-in page's first field is looked for after a navigation or a click (ms). */
export const ROUTINE_ENTRY_WAIT_MS = 2_000;

/** The note the model reads when the turn ends on a routine's sign-in page. */
export function routineDueText(site: string): string {
  return `(This is the sign-in page of ${site}. Hexactra signs in here with the routine it learned from an earlier sign-in, before your next step; do not type or click on this page now.)`;
}

/** The first field a routine looks for on its sign-in page: the first step's, else its first password field (a site that remembered the username). */
function entryFields(r: SignInRoutine): { first: string[]; password: string[] } {
  const first = r.steps[0]!;
  const pw = r.steps.find((s) => s.kind === 'password' || s.kind === 'login');
  return { first: first.kind === 'login' ? (first.passwordSelectors ?? []) : first.selectors, password: pw ? (pw.kind === 'login' ? (pw.passwordSelectors ?? []) : pw.selectors) : [] };
}

/**
 * Binds the routines of the run's owner, or does nothing: no service, the Knowledge Graph not in use for this run, no active routine, or no
 * saved-login tool offered to the run. Never throws.
 */
export async function bindSignInRoutines(d: HostDeps, built: BuiltRun, s: RunStart): Promise<void> {
  const svc = d.kgraphSignIn;
  if (!svc) return;
  const { ctx, profile } = built;
  let routines: ActiveRoutine[];
  try {
    if (!profile.registry.get('sign_in_with_saved_login')) return;
    if (!(await svc.usesRoutines(s.userId, { taskId: s.run.taskId ?? null, trigger: String(s.run.trigger), conversationId: s.run.conversationId ?? null }))) return;
    routines = await svc.active(s.userId);
  } catch (err) {
    d.log.warn(`run ${s.run.id}: sign-in routines not read: ${err instanceof Error ? err.name : 'error'}`);
    return;
  }
  if (routines.length === 0) return;
  const memory = ctx.memory as typeof ctx.memory & RoutineRunMemory;
  let running = false;
  let pending: ActiveRoutine | null = null;

  /** The routine for the page on screen now, when it is its sign-in page and the routine was not tried in this run. */
  const due = async (): Promise<ActiveRoutine | null> => {
    if (running) return null;
    const site = registrableDomain(await currentUrl(ctx as never));
    const r = site ? routines.find((x) => x.site === site && !(memory.signInRoutines?.tried ?? []).includes(x.site)) : undefined;
    if (!r) return null;
    const { first, password } = entryFields(r.routine);
    const at = (await routineFind(ctx as never, first, ROUTINE_ENTRY_WAIT_MS)) ?? (password.length ? await routineFind(ctx as never, password, 0) : null);
    return at ? r : null;
  };

  ctx.ext.hooks.signInPage = async () => {
    const r = await due().catch(() => null);
    if (!r) return null;
    pending = r;
    return routineDueText(r.site);
  };

  const previous = profile.betweenChunks?.bind(profile);
  profile.betweenChunks = async (c: HostContext): Promise<RunOutcome | null> => {
    const r = pending;
    pending = null;
    if (r) {
      // The turn that found the page ended with a look (E59.1); the routine's own calls start a fresh reply.
      if (ctx.state.stop === 'look') ctx.state.stop = null;
      ctx.state.reply = undefined;
      await replayRoutine(d, ctx, profile, r, () => (running = true), () => (running = false));
      ctx.state.reply = undefined;
    }
    if (ctx.state.stop === 'cancel' || ctx.ports.control.requested) return null;
    return previous ? previous(c) : null;
  };
}

/** One replay of one routine, its trace line, the model's line and the routine's record. Never throws. */
async function replayRoutine(d: HostDeps, ctx: HostContext, profile: BuiltRun['profile'], r: ActiveRoutine, start: () => void, end: () => void): Promise<void> {
  const memory = ctx.memory as typeof ctx.memory & RoutineRunMemory;
  memory.signInRoutines = { tried: [...new Set([...(memory.signInRoutines?.tried ?? []), r.site])] };
  start();
  // Every action through `executeTool` (the harness bridge the procedure replay uses); the observer still sees each call.
  const original = ctx.ports.observer;
  const { observer, watch } = watchCalls(original);
  (ctx.ports as { observer?: typeof observer }).observer = observer;
  const invoker = harnessToolInvoker(ctx, profile, watch);
  const run = async (name: string, args: Record<string, unknown>): Promise<RoutineActResult> => {
    const r = await invoker.invoke({ tool: name, args, step: `sign-in:${name}`, commitClass: false });
    return { ok: r.ok && !r.refused, ended: r.stopped || r.paused, text: r.text };
  };
  /** The saved login the routine signs in with: the one with its label, else the only exact one, looked up on the page now. */
  const loginRef = async (): Promise<string | RoutineActResult> => {
    const looked = await run('saved_logins', {});
    if (looked.ended) return looked;
    const lookup = sl(ctx).lookup;
    const exact = (lookup?.logins ?? []).filter((l) => l.exact);
    const named = r.routine.login ? exact.filter((l) => l.name === r.routine.login) : [];
    const pick = named.length === 1 ? named[0] : exact.length === 1 ? exact[0] : null;
    if (!pick) return { ok: false, text: exact.length === 0 ? 'no saved login matches this page' : 'several saved logins match this page, and the owner has not chosen one' };
    if (lookup?.ambiguous && lookup.chosen !== pick.ref && exact.length > 1) return { ok: false, text: 'several saved logins match this page, and the owner has not chosen one' };
    return pick.ref;
  };
  let ref: string | null = null;
  const act = async (a: RoutineAction): Promise<RoutineActResult> => {
    if (a.kind === 'click') return run('click', { selector: a.selector, reason: `sign in to ${r.site} with the learned routine` });
    if (a.kind === 'email_code') return run('type_email_code', { selector: a.selector, submit: a.submit, connection: null });
    if (!ref) {
      const got = await loginRef();
      if (typeof got !== 'string') return got;
      ref = got;
    }
    if (a.kind === 'saved_code') return run('type_saved_code', { ref, selector: a.selector, submit: a.submit });
    return run('sign_in_with_saved_login', { ref, username_selector: a.username, password_selector: a.password, submit: a.submit });
  };
  let line: string;
  let matched = false;
  try {
    const result = await replaySignInRoutine(r.routine, {
      find: (selectors, waitMs) => routineFind(ctx as never, selectors, waitMs),
      gone: (selectors, waitMs) => routineGone(ctx as never, selectors, waitMs),
      act,
    });
    line = replayLine(r.site, result);
    matched = result.kind === 'signed_in';
    if (result.kind === 'ended') return;
    await ctx.note('note', ROUTINE_STEP_ACTION, line, { ok: matched });
    ctx.memory.log.push(matched ? `${line}. You are signed in: carry on with the goal.` : `${line}. Sign in yourself from the page as it is now (the routine's own steps above are in the log).`);
  } catch (err) {
    d.log.warn(`run ${ctx.run.id}: sign-in routine for ${r.site} failed, handing over: ${err instanceof Error ? err.name : 'error'}`);
    line = `Routine did not match: it could not run (${err instanceof Error ? err.name : 'error'})`;
    await ctx.note('note', ROUTINE_STEP_ACTION, line, { ok: false }).catch(() => undefined);
    ctx.memory.log.push(`${line}. Sign in yourself.`);
  } finally {
    (ctx.ports as { observer?: typeof observer }).observer = original;
    end();
  }
  await d.kgraphSignIn?.recordReplay(ctx.run.userId, r.id, matched);
  await ctx.checkpoint().catch(() => undefined);
}
