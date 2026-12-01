// A page that is still loading after a submit is waiting, not stalling (E58.9, #1223). After a click, a key press or a submit, the page is
// asked whether it is busy (a spinner, `aria-busy`, a progress bar, a document still loading). While it is, the run waits with one cheap
// check every couple of seconds, outside `act` (no step, no budget, no stall feed), up to three minutes in total for that page: the model
// does not re-read an unchanged page meanwhile. Still busy after that, the run tries once more (reload and sign in again, real typing and a
// real click); still busy after the retry, it asks the owner to take over: the usual takeover handoff, as the last resort.
import { ACTION_TIMEOUT_MS } from './browser-port';
import type { BrowserContext } from './context';
import { currentUrl } from './page';
import { hostOf } from './policy';

/** The most a run waits for one busy page, in total (E58.9). */
export const BUSY_WAIT_MS = 180_000;
/** How often a busy page is asked again. */
export const BUSY_POLL_MS = 2_000;

/**
 * The page script that says whether the page is busy: the document still loading, a visible `aria-busy`, a progress bar, or a visible
 * spinner (a class or id word `spinner`, `loading`, `loader`, `busy`). It reads; no page text leaves the page, only the reason's name.
 * The marker comment lets a test fabric recognise it.
 */
export function busyScript(): string {
  return `/* hexactra:page-busy */(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity || 1) > 0; };
  if (document.readyState === 'loading') return { busy: true, why: 'loading' };
  for (const el of document.querySelectorAll('[aria-busy="true"]')) if (shown(el)) return { busy: true, why: 'aria-busy' };
  for (const el of document.querySelectorAll('[role=progressbar], progress')) if (shown(el)) return { busy: true, why: 'progress' };
  const word = /(^|[-_\\s])(spinner|spinning|loading|loader|busy)([-_\\s]|$)/i;
  for (const el of document.querySelectorAll('[class], [id]')) {
    const cls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
    if ((word.test(cls) || word.test(el.id || '')) && shown(el)) return { busy: true, why: 'spinner' };
  }
  return { busy: false, why: null };
})()`;
}

/** Whether the page is busy now, and why. Null when the page cannot be asked (never claim what is not known). Not an action. */
export async function pageBusy(ctx: BrowserContext): Promise<string | null> {
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: busyScript(), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { busy?: unknown; why?: unknown } | null | undefined) : null;
    return v && v.busy === true ? (typeof v.why === 'string' ? v.why.slice(0, 20) : 'busy') : null;
  } catch {
    return null;
  }
}

/** What a run remembers of a busy page between tool calls and jobs (E58.9): the page's host, the time waited, and whether it retried. */
export interface BusyMemory {
  host: string | null;
  waitedMs: number;
  retried?: boolean;
}

const sleepFor = (ctx: BrowserContext, ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

/** The retry the model is told to make once (E58.9): reload, sign in again with real typing, then a real click on the submit control. */
export const BUSY_RETRY_TEXT =
  'The page is still loading after 3 minutes. Try once more: reload the page (navigate to its address again), type the details again (sign_in_with_saved_login or type_text, without submit), then click the sign-in or submit button with click. Do not submit by script (run_javascript) and do not read the page while it loads: the run waits for it.';

/** The handoff prompt when a page is still busy after the wait and the retry (E58.9): it says exactly what was tried. */
export function busyHandoffPrompt(host: string | null): string {
  const where = host ? `The ${host} page` : 'The page';
  return `${where} is stuck loading. The agent waited 3 minutes, then reloaded it and tried again with real typing and a real click, and it is still loading. Take over the browser to get past it, then press Done: the agent carries on from there.`;
}

/**
 * The harness's own retry of a stuck sign-in (E58.22, #1264): reload the page, type the details again, tick "keep me signed in" again and
 * submit with a real click. `submitted` says whether it got as far as the submit; `text` is what the model reads of it. The retry's own
 * click waits again (through `act`), so `text` already says how that ended. Never throws.
 */
export type BusyRetry = () => Promise<{ submitted: boolean; text: string }>;

/** The memories with a wait running now: a second wait on the same run never starts beside it (one note per wait). Not persisted. */
const waiting = new WeakSet<object>();

/**
 * After an action that may submit (a click, a key press, a submit): while the page is busy, wait (Stop and Pause are checked before every
 * check). Returns '' when the page was not busy, a sentence for the model when it waited, or the retry text when it is still busy after the
 * total wait. With `retry` (a sign-in the harness can type again, E58.22) the harness retries itself instead of asking the model to, and
 * the retry's own wait follows. A page still busy after the retry asks the owner to take over (the handoff ends the chunk). Never throws.
 */
export async function waitWhileBusy(ctx: BrowserContext, opts: { retry?: BusyRetry } = {}): Promise<string> {
  // A wait already running for this run (a call the model port gave up on, a second reply): this one adds nothing beside it.
  if (waiting.has(ctx.memory)) return '';
  waiting.add(ctx.memory);
  let stuck: { host: string | null; why: string; seconds: number };
  try {
    const first = await pageBusy(ctx);
    if (!first) {
      delete ctx.memory.busy;
      return '';
    }
    const out = await waitFor(ctx, first);
    if (typeof out === 'string') return out;
    stuck = out;
  } finally {
    waiting.delete(ctx.memory);
  }
  const { host } = stuck;
  if (!ctx.memory.busy?.retried) {
    // The one retry: the page's own wait starts again after it.
    ctx.memory.busy = { host, waitedMs: 0, retried: true };
    if (!opts.retry) return ` ${BUSY_RETRY_TEXT}`;
    let done: { submitted: boolean; text: string };
    try {
      done = await opts.retry();
    } catch {
      done = { submitted: false, text: '' };
    }
    if (done.submitted) return ` The page was still loading after ${stuck.seconds} s, so the run reloaded it and signed in again itself. ${done.text}`.trimEnd();
    // The retry could not get as far as the submit: the owner takes over now.
  }
  return takeOver(ctx, host);
}

/** The wait itself: '' (stopped), the model's sentence when the page finished, or what is known of a page still busy after the whole wait. */
async function waitFor(ctx: BrowserContext, first: string): Promise<string | { host: string | null; why: string; seconds: number }> {
  const clock = ctx.ports.clock;
  const host = hostOf(await currentUrl(ctx));
  const mem: BusyMemory = ctx.memory.busy && ctx.memory.busy.host === host ? ctx.memory.busy : { host, waitedMs: 0 };
  ctx.memory.busy = mem;
  await ctx.setActivity('acting', { action: { type: 'wait_for' }, reason: 'the page is loading', timeoutMs: Math.max(0, BUSY_WAIT_MS - mem.waitedMs) });
  const started = clock.now();
  const startWaited = mem.waitedMs;
  let why: string | null = first;
  while (why && mem.waitedMs < BUSY_WAIT_MS) {
    if (ctx.ports.control.requested || ctx.ports.control.pauseRequested) return '';
    await sleepFor(ctx, BUSY_POLL_MS);
    mem.waitedMs = startWaited + (clock.now() - started);
    why = await pageBusy(ctx);
  }
  await ctx.setActivity('thinking');
  const seconds = Math.round((mem.waitedMs - startWaited) / 1000);
  if (!why) {
    delete ctx.memory.busy;
    // One step of the trace: the harness's own words, never page text. Not an action: no budget and no stall.
    await ctx.note('note', 'busy_wait', `Waited ${seconds} s for the page to finish loading.`);
    return ` (The page was loading for ${seconds} s and has finished: look at it now.)`;
  }
  ctx.memory.stuckOnPage = true;
  await ctx.note('note', 'busy_wait', `The page is still loading after ${Math.round(mem.waitedMs / 1000)} s (${why}).`, { ok: false });
  return { host, why, seconds: Math.round(mem.waitedMs / 1000) };
}

/** Waited and retried: the owner takes over, the last resort. The question is the harness's own, never the model's. */
async function takeOver(ctx: BrowserContext, host: string | null): Promise<string> {
  const parsed = ctx.ports.questions.parse({ kind: 'other', input: 'takeover', prompt: busyHandoffPrompt(host) });
  delete ctx.memory.busy;
  if (parsed.ok && (await ctx.askPerson({ ...parsed.spec, source: 'stall' }, Date.now()))) return ' The page is still loading after a retry: the owner was asked to take over. Wait for them.';
  return ` The page is still loading after a retry, and nobody could be asked. Say so in finish.`;
}
