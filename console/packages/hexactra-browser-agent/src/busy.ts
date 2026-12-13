// A page that is still loading after a submit is waiting, not stalling (E58.9, #1223). After a click, a key press or a submit, the page is
// asked whether it is busy (a spinner, `aria-busy`, a progress bar, a document still loading). While it is, the run waits with one cheap
// check every couple of seconds, outside `act` (no step, no budget, no stall feed), up to three minutes in total for that page: the model
// does not re-read an unchanged page meanwhile. Still busy after that, the run tries once more; still busy after the retry, the run ends as
// failed with what happened (E59.11, #1317): the owner never takes the browser over for a page that keeps loading. A sign-in the harness
// can type again (a saved login) is retried by the harness itself: a fresh browser, the sign-in page again, the login typed again and a real
// click on Sign in; still loading after that, the run ends with the stop reason `site_blocked_signin` and the evidence. Such a sign-in
// waits less (E54.8, #1480): 90 s at most, and 45 s when the page does not change at all, which is the site refusing it, not a slow page.
import { ACTION_TIMEOUT_MS } from './browser-port';
import type { BrowserContext } from './context';
import { hostOf } from './policy';
import { noteSignInBlocked } from './sign-in-typing';

/** The most a run waits for one busy page, in total (E58.9). */
export const BUSY_WAIT_MS = 180_000;
/** How often a busy page is asked again. */
export const BUSY_POLL_MS = 2_000;
/**
 * A loading sign on a page that does not change at all for this long is not loading (#1361): the address, the DOM (no node added, removed or its text
 * rewritten), the element count and the network requests all stay the same. Not for a document still loading, and not on a sign-in (a password field showing, or a host a saved
 * login was typed on), where a stuck spinner is the site refusing the sign-in and keeps the whole wait.
 */
export const STATIC_BUSY_MS = 15_000;
/**
 * The most a run waits for a sign-in page the harness can retry (a saved login was typed on its host, E54.8, #1480). The owner's runs: a
 * sign-in that finished did so within 78 s; the ones that hit three minutes never finished (the site had refused the sign-in, #1317).
 */
export const BUSY_WAIT_SIGNIN_MS = 90_000;
/**
 * On that sign-in page, a loading sign whose page does not change at all for this long is stuck, not loaded (E54.8): the wait ends and the
 * harness's own retry (E59.11) runs at once. A page that keeps changing keeps waiting, up to `BUSY_WAIT_SIGNIN_MS`.
 */
export const STATIC_SIGNIN_MS = 45_000;

/**
 * The page script that says whether the page is busy: the document still loading, a visible `aria-busy`, a progress bar, or a visible
 * spinner (a class or id word `spinner`, `loading`, `loader`, `busy`). It reads; no page text leaves the page, only the reason's name.
 * The marker comment lets a test fabric recognise it.
 */
export function busyScript(): string {
  return `/* hexactra:page-busy */(() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 0, vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const shown = (el) => { const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; if (vw > 0 && vh > 0 && (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw)) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity || 1) > 0; };
  const indeterminate = (el) => el.tagName === 'PROGRESS' ? !el.hasAttribute('value') : !el.hasAttribute('aria-valuenow');
  const sig = () => { let pw = false; for (const el of document.querySelectorAll('input[type=password]')) if (shown(el)) { pw = true; break; } if (!window.__hexactraBusyMut) { window.__hexactraBusyMut = { n: 0 }; new MutationObserver((m) => { window.__hexactraBusyMut.n += m.length; }).observe(document, { subtree: true, childList: true, characterData: true }); } return { sig: [location.href, window.__hexactraBusyMut.n, document.getElementsByTagName('*').length, performance.getEntriesByType('resource').length].join('|'), pw }; };
  const out = (why) => Object.assign({ busy: true, why }, sig());
  if (document.readyState === 'loading') return out('loading');
  for (const el of document.querySelectorAll('[aria-busy="true"]')) if (shown(el)) return out('aria-busy');
  for (const el of document.querySelectorAll('[role=progressbar], progress')) if (indeterminate(el) && shown(el)) return out('progress');
  const word = /(^|[-_\\s])(spinner|spinning|loading|loader|busy)([-_\\s]|$)/i;
  for (const el of document.querySelectorAll('[class], [id]')) {
    const cls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
    if ((word.test(cls) || word.test(el.id || '')) && shown(el)) return out('spinner');
  }
  return { busy: false, why: null };
})()`;
}

/** A busy sign as read: why, the page's signature (address, DOM mutation, element and resource counts; never page text) and whether a password field shows. */
interface BusyRead {
  why: string | null;
  sig: string | null;
  password: boolean;
}

async function readBusy(ctx: BrowserContext): Promise<BusyRead> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: busyScript(), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { busy?: unknown; why?: unknown; sig?: unknown; pw?: unknown } | null | undefined) : null;
    if (!v || v.busy !== true) return { why: null, sig: null, password: false };
    return { why: typeof v.why === 'string' ? v.why.slice(0, 20) : 'busy', sig: typeof v.sig === 'string' ? v.sig.slice(0, 2000) : null, password: v.pw === true };
  } catch {
    return { why: null, sig: null, password: false };
  }
}

/** Whether the page is busy now, and why. Null when the page cannot be asked (never claim what is not known). Not an action. */
export async function pageBusy(ctx: BrowserContext): Promise<string | null> {
  return (await readBusy(ctx)).why;
}

/** What a run remembers of a busy page between tool calls and jobs (E58.9): the page's host, the time waited, and whether it retried. */
export interface BusyMemory {
  host: string | null;
  waitedMs: number;
  retried?: boolean;
  /** E59.11: the seconds of the first wait, for the evidence when the retry's wait ends the run too. */
  firstWaitS?: number;
}

/**
 * What a run keeps of a sign-in that kept loading (E59.11, #1317), for the evidence: the site, each wait in seconds, and what the harness did
 * about it. Facts the harness recorded only; never page text, never a value typed. Persisted with the memory.
 */
export interface StuckSignInMemory {
  host: string | null;
  /** The seconds of each wait that ended with the page still loading, oldest first (at most four). */
  waits: number[];
  /** The harness's one retry was made (a run retries a stuck sign-in once). */
  retried?: boolean;
  /** The browser before the retry: restarted, kept (no restart offered, or another session uses the profile) or a restart that failed. */
  restart?: 'restarted' | 'kept' | 'failed';
  /** How the retry ended: it submitted again, the sign-in form was not on the page, a dialog covered Sign in, or it could not type the login again. */
  retry?: 'submitted' | 'no_form' | 'covered' | 'not_typed';
}

const sleepFor = (ctx: BrowserContext, ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

/** The retry the model is told to make once (E58.9): reload, sign in again with real typing, then a real click on the submit control. */
export const BUSY_RETRY_TEXT =
  'The page is still loading after 3 minutes. Try once more: reload the page (navigate to its address again), type the details again (sign_in_with_saved_login or type_text, without submit), then click the sign-in or submit button with click. Do not submit by script (run_javascript) and do not read the page while it loads: the run waits for it.';

/**
 * The harness's own retry of a stuck sign-in (E58.22, #1264): open the sign-in page again (`at.url`, the address that kept loading, read
 * before the browser restarts; the page's own address when absent), type the details again, tick "keep me signed in" again and submit with a
 * real click. `submitted` says whether it got as far as the submit; `how` how it ended; `text` is what the model reads of it. The retry's
 * own click waits again (through `act`), so `text` already says how that ended. Never throws.
 */
export type BusyRetry = (at?: { url: string | null }) => Promise<{ submitted: boolean; text: string; how?: 'clicked' | 'pressed' | 'no_form' | 'covered' }>;

/** E59.11: the sign-in a saved login typed on this site in this job, which the harness can retry itself. Job-local: a closure. */
export interface SignInRetryHandle {
  host: string | null;
  retry: BusyRetry;
}

/**
 * A saved login typed its password on `host` (E59.11): a page on that host that keeps loading after any submit (the tool's own, or the
 * model's click on Sign in) is retried by the harness with `retry`, never by the model and never by the owner. For the rest of the job.
 */
export function registerSignInRetry(ctx: BrowserContext, host: string | null, retry: BusyRetry): void {
  ctx.ext.state.signIn = { host, retry };
}

/** The memories with a wait running now: a second wait on the same run never starts beside it (one note per wait). Not persisted. */
const waiting = new WeakSet<object>();

/** What is known of a page still busy after the whole wait. */
interface Stuck {
  host: string | null;
  url: string | null;
  title: string | null;
  why: string;
  seconds: number;
}

/**
 * After an action that may submit (a click, a key press, a submit): while the page is busy, wait (Stop and Pause are checked before every
 * check). Returns '' when the page was not busy, a sentence for the model when it waited, or the retry text when it is still busy after the
 * total wait. With a sign-in retry (`retry`, or one registered for the page's host, E58.22, E59.11) the harness retries itself in a fresh
 * browser instead of asking the model to, and the retry's own wait follows. A page still busy after the retry ends the run as failed with
 * the evidence (E59.11): `site_blocked_signin` for a sign-in, `stalled` for any other page. Never asks the owner to take over. Never throws.
 */
export async function waitWhileBusy(ctx: BrowserContext, opts: { retry?: BusyRetry } = {}): Promise<string> {
  // A wait already running for this run (a call the model port gave up on, a second reply): this one adds nothing beside it.
  if (waiting.has(ctx.memory)) return '';
  waiting.add(ctx.memory);
  let stuck: Stuck;
  try {
    const first = await readBusy(ctx);
    if (!first.why) {
      delete ctx.memory.busy;
      return '';
    }
    const out = await waitFor(ctx, first, !!opts.retry);
    if (typeof out === 'string') return out;
    stuck = out;
  } finally {
    waiting.delete(ctx.memory);
  }
  const registered = ctx.ext.state.signIn && ctx.ext.state.signIn.host === stuck.host ? ctx.ext.state.signIn.retry : undefined;
  const retry = opts.retry ?? registered;
  if (retry || (ctx.memory.stuckSignIn && ctx.memory.stuckSignIn.host === stuck.host)) return stuckSignIn(ctx, stuck, retry);
  if (!ctx.memory.busy?.retried) {
    // The one retry, the model's (a page the harness cannot sign in to again): the page's own wait starts again after it.
    ctx.memory.busy = { host: stuck.host, waitedMs: 0, retried: true, firstWaitS: stuck.seconds };
    return ` ${BUSY_RETRY_TEXT}`;
  }
  return endStuckPage(ctx, stuck);
}

/** The wait itself: '' (stopped), the model's sentence when the page finished, or what is known of a page still busy after the whole wait. */
async function waitFor(ctx: BrowserContext, first: BusyRead, harnessRetry = false): Promise<string | Stuck> {
  const clock = ctx.ports.clock;
  const place = await activeTab(ctx);
  const host = hostOf(place.url);
  const mem: BusyMemory = ctx.memory.busy && ctx.memory.busy.host === host ? ctx.memory.busy : { host, waitedMs: 0 };
  ctx.memory.busy = mem;
  // The static check (#1361): since when the page's signature has not changed. A sign-in the harness can retry waits less (E54.8).
  // The retry's own wait (a sign-in on this host already kept loading in this run, E59.11) is a sign-in wait too.
  const signIn = harnessRetry || (!!ctx.ext.state.signIn && ctx.ext.state.signIn.host === host) || (!!ctx.memory.stuckSignIn && ctx.memory.stuckSignIn.host === host);
  const limit = signIn ? BUSY_WAIT_SIGNIN_MS : BUSY_WAIT_MS;
  await ctx.setActivity('acting', { action: { type: 'wait_for' }, reason: 'the page is loading', timeoutMs: Math.max(0, limit - mem.waitedMs) });
  const started = clock.now();
  const startWaited = mem.waitedMs;
  let read: BusyRead = first;
  let why: string | null = first.why;
  let sigSince = clock.now();
  let still = false;
  let stuckStill = false;
  let changes = 0;
  while (why && mem.waitedMs < limit) {
    if (ctx.ports.control.requested || ctx.ports.control.pauseRequested) return '';
    await sleepFor(ctx, BUSY_POLL_MS);
    mem.waitedMs = startWaited + (clock.now() - started);
    const next = await readBusy(ctx);
    if (next.sig === null || next.sig !== read.sig) {
      sigSince = clock.now();
      if (next.sig !== null && read.sig !== null) changes += 1;
    }
    read = next;
    why = next.why;
    if (why && why !== 'loading' && read.sig !== null && !read.password && !signIn && clock.now() - sigSince >= STATIC_BUSY_MS) {
      still = true;
      break;
    }
    // E54.8: on a sign-in the harness can retry, a page that does not change at all is the site refusing it: stop waiting and retry now.
    if (why && why !== 'loading' && read.sig !== null && signIn && clock.now() - sigSince >= STATIC_SIGNIN_MS) {
      stuckStill = true;
      break;
    }
  }
  await ctx.setActivity('thinking');
  const seconds = Math.round((mem.waitedMs - startWaited) / 1000);
  if (still) {
    delete ctx.memory.busy;
    await ctx.note('note', 'busy_wait', `Waited ${seconds} s: the page showed a loading sign (${why}) but did not change for ${STATIC_BUSY_MS / 1000} s, so it was treated as loaded.`);
    return ` (The page showed a loading sign for ${seconds} s but nothing on it changed: look at it now.)`;
  }
  if (!why) {
    delete ctx.memory.busy;
    // One step of the trace: the harness's own words, never page text. Not an action: no budget and no stall.
    await ctx.note('note', 'busy_wait', `Waited ${seconds} s for the page to finish loading.`);
    return ` (The page was loading for ${seconds} s and has finished: look at it now.)`;
  }
  ctx.memory.stuckOnPage = true;
  if (stuckStill) {
    // The harness's words and counts only (E54.8): never page text, never an address.
    await ctx.note('note', 'busy_wait', `The sign-in page showed a loading sign (${why}) and did not change for ${STATIC_SIGNIN_MS / 1000} s: treated as stuck after ${Math.round(mem.waitedMs / 1000)} s (${changes} ${changes === 1 ? 'change' : 'changes'} seen).`, { ok: false });
  } else if (signIn) {
    await ctx.note('note', 'busy_wait', `The page is still loading after ${Math.round(mem.waitedMs / 1000)} s (${why}; ${changes} ${changes === 1 ? 'change' : 'changes'} seen).`, { ok: false });
  } else {
    await ctx.note('note', 'busy_wait', `The page is still loading after ${Math.round(mem.waitedMs / 1000)} s (${why}).`, { ok: false });
  }
  const now = await activeTab(ctx);
  return { host, url: now.url ?? place.url, title: now.title, why, seconds: Math.round(mem.waitedMs / 1000) };
}

/** The active tab's address and title, as the browser reports them (never the model's words). Not an action. */
async function activeTab(ctx: BrowserContext): Promise<{ url: string | null; title: string | null }> {
  try {
    const op = await ctx.ext.browser.act({ type: 'tabs' }, ACTION_TIMEOUT_MS);
    const tabs = (op.result?.tabs as Record<string, unknown>[] | undefined) ?? [];
    const active = tabs.find((t) => t.active === true);
    const url = typeof active?.url === 'string' ? active.url : null;
    const title = typeof active?.title === 'string' && active.title.trim() ? active.title.replace(/\s+/g, ' ').trim().slice(0, 120) : null;
    return { url, title };
  } catch {
    return { url: null, title: null };
  }
}

/**
 * A sign-in that kept loading (E59.11, #1317). The first time: a fresh browser (the host's restart, the profile kept), then the harness's
 * retry through `act` (every action a step, through the gates, the origin guard and intent recording as always). After that, or when no
 * retry can be made: the run ends as failed with `site_blocked_signin` and the evidence. Never a takeover.
 */
async function stuckSignIn(ctx: BrowserContext, stuck: Stuck, retry: BusyRetry | undefined): Promise<string> {
  const prior = ctx.memory.stuckSignIn;
  const ev: StuckSignInMemory = prior && prior.host === stuck.host ? prior : { host: stuck.host, waits: [] };
  ev.waits = [...ev.waits, stuck.seconds].slice(-4);
  ctx.memory.stuckSignIn = ev;
  if (ev.retried || !retry) return endSignIn(ctx, ev, stuck);
  ev.retried = true;
  // The retry's own wait starts from zero.
  ctx.memory.busy = { host: stuck.host, waitedMs: 0, retried: true };
  ev.restart = await restartBrowser(ctx);
  if (ctx.state.stop || ctx.ports.control.requested || ctx.ports.control.pauseRequested) return '';
  let done: Awaited<ReturnType<BusyRetry>>;
  try {
    done = await retry({ url: stuck.url });
  } catch {
    done = { submitted: false, text: '' };
  }
  ev.retry = !done.submitted ? 'not_typed' : done.how === 'no_form' || done.how === 'covered' ? done.how : 'submitted';
  // The retry's own wait ended the run (the page kept loading again), or the owner pressed Stop or Pause meanwhile.
  if (ctx.state.finished || ctx.state.stop === 'cancel' || ctx.state.stop === 'owner_pause') return done.text ? ` ${done.text}` : '';
  if (!done.submitted) return endSignIn(ctx, ev, stuck);
  const how = ev.restart === 'restarted' ? 'restarted the browser and opened the sign-in page again' : 'opened the sign-in page again';
  return ` The page was still loading after ${stuck.seconds} s, so the run ${how}. ${done.text}`.trimEnd();
}

/** E59.11: the host restarts the profile's browser before the retry. A step of the trace either way; never fails the run. */
async function restartBrowser(ctx: BrowserContext): Promise<NonNullable<StuckSignInMemory['restart']>> {
  const hook = ctx.ext.hooks.restartBrowser;
  if (!hook) return 'kept';
  await ctx.setActivity('acting', { action: { type: 'restart_browser' }, reason: 'restart the browser to sign in again' });
  let out: { restarted: boolean; summary: string };
  try {
    out = await hook();
  } catch {
    out = { restarted: false, summary: 'Could not restart the browser; continued with it as it was' };
  }
  await ctx.setActivity('thinking');
  await ctx.note('browser', 'browser_restart', out.summary, { ok: out.restarted });
  if (out.restarted) return 'restarted';
  return /another session/.test(out.summary) ? 'kept' : 'failed';
}

/** The evidence of a sign-in the site never completed (E59.11): the harness's own words from what it recorded. Never page text but the title. */
export function signInBlockedEvidence(ev: StuckSignInMemory, title: string | null): string {
  const site = ev.host ?? 'the site';
  const [first, ...later] = ev.waits;
  const parts = [`The sign-in at ${site} did not complete: after Sign in was submitted, the page kept loading for ${first ?? 0} s.`];
  if (ev.retried) {
    const restart = ev.restart === 'restarted' ? 'restarted the browser (same profile), ' : ev.restart === 'failed' ? 'could not restart the browser, ' : '';
    if (ev.retry === 'submitted') parts.push(`The run ${restart}opened the sign-in page again, typed the saved login again and submitted it again.`);
    else if (ev.retry === 'no_form') parts.push(`The run ${restart}opened the sign-in page again; the sign-in form was not on it.`);
    else if (ev.retry === 'covered') parts.push(`The run ${restart}opened the sign-in page again and typed the saved login again; a dialog covered Sign in.`);
    else parts.push(`The run ${restart}opened the sign-in page again but could not type the saved login again.`);
  } else parts.push('The run could not sign in again by itself (no saved login was typed on this page in this job).');
  if (later.length) parts.push(`After the next submit the page kept loading for ${later[later.length - 1]} s.`);
  if (title) parts.push(`The page's title now: "${title}".`);
  parts.push('The site did not let this browser sign in; it was not asked to take over.');
  return parts.join(' ');
}

/** End the run: the site blocked the sign-in (E59.11). A failure note with the screen, then a failed finish with the typed stop reason. */
async function endSignIn(ctx: BrowserContext, ev: StuckSignInMemory, stuck: Stuck): Promise<string> {
  // Ended by the wait after the retry's own submit (the retry is still under way): it got as far as the submit.
  if (ev.retried && !ev.retry) ev.retry = 'submitted';
  const evidence = signInBlockedEvidence(ev, stuck.title);
  noteSignInBlocked(ctx, 'loading');
  return endRun(ctx, 'sign_in_blocked_site', evidence, 'site_blocked_signin', `${ev.host ? `The site ${ev.host}` : 'The site'} did not complete the sign-in (it kept loading after a retry).`);
}

/** End the run: a page that is not a sign-in kept loading after the wait and the model's retry (E59.11): failed as `stalled`, with the facts. */
async function endStuckPage(ctx: BrowserContext, stuck: Stuck): Promise<string> {
  const first = ctx.memory.busy?.firstWaitS;
  const evidence =
    `The page at ${stuck.host ?? 'this site'} kept loading: ${first !== undefined ? `${first} s after one action, then ` : ''}${stuck.seconds} s after a later action.` +
    `${stuck.title ? ` The page's title now: "${stuck.title}".` : ''} It was not handed over to the owner.`;
  return endRun(ctx, 'page_kept_loading', evidence, 'stalled', 'The page kept loading after the wait and a retry.');
}

async function endRun(ctx: BrowserContext, action: string, evidence: string, stopReason: 'site_blocked_signin' | 'stalled', error: string): Promise<string> {
  const seq = await ctx.note('note', action, evidence, { ok: false });
  try {
    await ctx.attachShot(seq, 'failure', await ctx.shoot('failure'));
  } catch {
    // A missing picture never changes how the run ends.
  }
  delete ctx.memory.busy;
  ctx.memory.log.push(`(${evidence})`);
  ctx.state.finished = { success: false, result: evidence, stopReason, error };
  ctx.state.stop = 'finish';
  return ` ${evidence} The run ends here as failed.`;
}
