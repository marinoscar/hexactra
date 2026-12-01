// A plan of browser actions in one model turn (E58.27, #1278): the browser waited on the model between every action (one call per action, 2-5 s
// each, ~17 s on a local model). A plan runs a few actions in order without a model call in between, each through the run's own tools and so
// through `executeTool` (Stop and Pause before each, the gates, intent recording, the step, the stall feed), and stops early at anything the
// model should look at first.
import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import type { BrowserContext, PagePlace } from '../context';
import { pageDigest } from '../page';

/** The tools a plan may run: actions on the page and the sign-in typing. Never a question, a look, finish, a script, tabs or the desktop. */
export const PLAN_TOOLS: readonly string[] = [
  'type_text',
  'click',
  'click_mark',
  'click_at',
  'press_key',
  'key',
  'type_keys',
  'scroll',
  'scroll_at',
  'hover_at',
  'wait_for',
  'navigate',
  'go_back',
  'type_handoff_secret',
  'sign_in_with_saved_login',
  'type_saved_code',
  'fill_from_identity',
];

/** Most steps in one plan. */
export const PLAN_MAX_STEPS = 8;

const plannable = new Set(PLAN_TOOLS);

/** How the page moved between two checks (E58.27): a new address, a new title, a dialog opened or closed, a new announcement; null: it did not. */
export function pageMoved(before: PagePlace | null, now: PagePlace | null): string | null {
  if (!now) return 'the page could not be checked after it';
  if (!before) return null;
  if (before.url !== now.url) return 'the page went to a new address';
  if (before.title !== now.title) return 'the page changed its title';
  if (now.dialogs > before.dialogs) return `a dialog opened${now.dialog ? ` ("${now.dialog}")` : ''}`;
  if (now.dialogs < before.dialogs) return 'a dialog closed';
  if (now.alert && now.alert !== before.alert) return `the page announced "${now.alert}"`;
  return null;
}

/** Where the page is now, from the one page check (no step, no budget, no stall feed). */
async function placeNow(ctx: BrowserContext): Promise<PagePlace | null> {
  ctx.ext.state.place = null;
  await pageDigest(ctx);
  return ctx.ext.state.place ?? null;
}

const notRun = (from: number, to: number) => (from > to ? '' : from === to ? ` Step ${from} was not run.` : ` Steps ${from}-${to} were not run.`);

export const browserPlan = defineRunnerTool({
  name: 'browser_plan',
  group: 'browser',
  family: 'browser',
  description: `Run a short plan of browser actions in order, without waiting for a model call between them: for example type the username, type the password, tick "keep me signed in", then click Sign in. Each step is { tool, args }: tool is one of ${PLAN_TOOLS.join(', ')}, and args are exactly what that tool takes. The plan stops early, and says why, when a step fails, asks a person or ends the turn, sends something that commits (a confirmed click, typing that submits a secret), or moves the page (a new address or title, a dialog opens or closes, the page announces something). Put the one step that moves the page last. 2-${PLAN_MAX_STEPS} steps.`,
  parameters: z.object({
    steps: z
      .array(z.object({ tool: z.string().max(60), args: z.record(z.string(), z.unknown()) }))
      .min(2)
      .max(PLAN_MAX_STEPS),
    reason: z.string().max(500),
  }),
  // The steps' arguments are each tool's own schema: an open object, which strict function calling refuses.
  strict: false,
  runsTools: true,
  // A policy that lets one reply carry several actions (E54.1) batches that way instead; the two are not combined.
  available: (ctx: BrowserContext) => ctx.ports.policy.policy.planActions === true && (ctx.ports.policy.policy.actionsPerReply ?? 1) <= 1,
  usage: 'browser_plan: when you know the next few actions on a page (fill a form, tick a box, then submit), send them as one plan instead of one call each; put the step that moves the page last.',
  execute: async (ctx: BrowserContext, { steps }) => {
    const tools = ctx.tools;
    if (!tools) return 'Not run: a plan cannot run here. Send the actions one at a time.';
    // Every step is checked before any runs: a plan either starts whole or not at all.
    const problems = steps.flatMap((s, i) => {
      const why = !plannable.has(s.tool) ? `${s.tool} cannot be part of a plan` : tools.check(s.tool, s.args);
      return why ? [`step ${i + 1}: ${why}`] : [];
    });
    if (problems.length) return `Not run: ${problems.join('; ')}. Nothing was done; fix the plan or send the actions one at a time.`;
    const lines: string[] = [];
    let before = await placeNow(ctx);
    for (const [i, s] of steps.entries()) {
      const r = await tools.run(s.tool, s.args);
      lines.push(`${i + 1}. ${s.tool}: ${r.text}`);
      const last = i === steps.length - 1;
      if (last) break;
      let why: string | null = null;
      if (r.ended) why = 'it ended this turn';
      else if (r.failed) why = 'it did not work';
      // A confirmed or risky click, or anything after an approval, commits: look at the result first. Typing a secret into a field without
      // submitting it is recorded as an intent too, but sends nothing, so the plan goes on.
      else if (r.gatedIntent || (r.intent && s.args.submit !== false)) why = 'it may have committed something';
      else if (!r.fill) {
        const now = await placeNow(ctx);
        why = pageMoved(before, now);
        before = now;
      }
      if (why) {
        lines.push(`Plan stopped after step ${i + 1} (${s.tool}): ${why}.${notRun(i + 2, steps.length)} Look at the page, then send the next action.`);
        break;
      }
    }
    return lines.join('\n');
  },
});
