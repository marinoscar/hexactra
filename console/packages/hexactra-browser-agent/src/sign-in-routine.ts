// A sign-in routine's page reads (E59.1, #1292), for the host that replays it: find a step's element (the first candidate that matches
// exactly one visible element, polling while the page draws it) and wait for the sign-in field to go. Reads only: no step, no budget, no
// stall feed. The replay itself (the package `@marinoscar/hexactra-kgraph/sign-in`) runs every action as a tool of the run.
import { ACTION_TIMEOUT_MS } from './browser-port';
import type { BrowserContext } from './context';
import { firstSingle, noneShown, routineFindScript } from './routine-script';

export { firstSingle, noneShown, ROUTINE_FIND_MARKER, routineFindScript } from './routine-script';

/** How often a step's element is looked for while the page draws it. */
export const ROUTINE_POLL_MS = 500;

const sleepFor = (ctx: BrowserContext, ms: number) => (ctx.ext.busySleep ? ctx.ext.busySleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

/** The counts of visible matches of each candidate now; null when the page cannot be asked. */
export async function routineCounts(ctx: BrowserContext, selectors: readonly string[]): Promise<number[] | null> {
  if (selectors.length === 0) return [];
  try {
    const op = await ctx.ext.browser.act({ type: 'evaluate', script: routineFindScript(selectors), await_promise: false }, ACTION_TIMEOUT_MS);
    const v = op.state === 'succeeded' ? (op.result?.value as { counts?: unknown } | null | undefined) : null;
    return v && Array.isArray(v.counts) && v.counts.every((n) => typeof n === 'number') ? (v.counts as number[]) : null;
  } catch {
    return null;
  }
}

/** Polls until `done` holds or `waitMs` passed (at least one look); Stop and Pause end it at once. */
async function poll<T>(ctx: BrowserContext, waitMs: number, look: () => Promise<T | null>): Promise<T | null> {
  const until = Date.now() + Math.max(0, waitMs);
  let slept = 0;
  for (;;) {
    const found = await look();
    if (found !== null) return found;
    if (ctx.ports.control.requested || ctx.ports.control.pauseRequested) return null;
    if (Date.now() >= until || slept >= waitMs) return null;
    await sleepFor(ctx, ROUTINE_POLL_MS);
    slept += ROUTINE_POLL_MS;
  }
}

/** The first candidate that matches exactly one visible element, looked for up to `waitMs`; null when none does. */
export async function routineFind(ctx: BrowserContext, selectors: readonly string[], waitMs: number): Promise<string | null> {
  return poll(ctx, waitMs, async () => {
    const counts = await routineCounts(ctx, selectors);
    const i = counts ? firstSingle(counts) : -1;
    return i >= 0 ? selectors[i]! : null;
  });
}

/** Whether no candidate matches a visible element, waiting up to `waitMs` for them to go. A page that cannot be asked is not gone. */
export async function routineGone(ctx: BrowserContext, selectors: readonly string[], waitMs: number): Promise<boolean> {
  if (selectors.length === 0) return true;
  return (
    (await poll(ctx, waitMs, async () => {
      const counts = await routineCounts(ctx, selectors);
      return counts && noneShown(counts) ? true : null;
    })) === true
  );
}
