// The browser's side of the decision gate (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "When it acts", "Never
// commit-class"). The harness owns the gate, the thresholds, the shuffling and the hand-back; this file gives it, through
// `LoopProfile.decision`, the round's state and questions (E62.4's fixed templates over the masked marks of the page the model was shown)
// and the routine action an option id maps to:
//   - a mark id → `click_mark` on that mark, only when it is still a routine mark (`routineMark`: never a field, a file chooser, a frame
//     from another site, a risky or never-click label); the reason the step carries is a fixed sentence, never page text;
//   - `scroll` → the run's own `scroll` tool, one screen down;
//   - `wait` → `wait`, a step the model is never offered: it waits a moment for the page to load, then the next round looks again.
// It never maps anything to typing, a secret, an upload or a navigation. The gates run on the chosen action exactly as on the LLM's.
import { z } from 'zod';

import { defineRunnerTool, STOPPED_TEXT, type DecisionProfile, type DecisionRoundQuestions, type DecisionRoutineAction } from '@marinoscar/hexactra-agent';
import type { BrowserContext } from '../context';
import { parseDecisionMarks, type DecisionMark } from './marks';
import { buildDecisionState, D1_SCROLL, D1_WAIT, d1NextMarkQuestion, d2LandedQuestion, d3PageTypeQuestion, fitsQuestion, FITS_YES_MIN } from './questions';
import { routineMark } from './routine';

/** How far a decision-model scroll goes: about one screen. */
export const DECISION_SCROLL_DY = 600;
/** How long a decision-model wait lasts. */
export const DECISION_WAIT_MS = 2_000;
/** The reason a decision-model click carries (the step's reasoning): fixed, never page or model text. */
export const DECISION_CLICK_REASON = 'A routine step of the current plan item, chosen by the decision model.';
/** The name of the decision model's wait step. */
export const DECISION_WAIT_TOOL = 'wait';

const sleep = (ctx: BrowserContext, ms: number): Promise<boolean> => {
  const signal = ctx.ports.control.abortSignal;
  if (signal.aborted) return Promise.resolve(false);
  if (ctx.ext.busySleep) return ctx.ext.busySleep(ms).then(() => !signal.aborted);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

/**
 * The decision model's wait: a moment for a page that is still loading. Never offered to the model (it is not in the registry); the gate
 * runs it through `executeTool` like any other step. It sends nothing to the page and records one step.
 */
export const decisionWait = defineRunnerTool({
  name: DECISION_WAIT_TOOL,
  group: 'browser',
  family: 'browser',
  batch: 'fill',
  description: 'Wait a moment for the page to finish loading (a decision-model step; never offered to the model).',
  parameters: z.object({ ms: z.number().int().min(250).max(5_000) }),
  execute: async (ctx: BrowserContext, { ms }) => {
    const started = Date.now();
    if (!(await sleep(ctx, ms))) {
      ctx.state.stop = 'cancel';
      return STOPPED_TEXT;
    }
    await ctx.record('action', DECISION_WAIT_TOOL, { ms }, true, `Waited ${Math.round(ms / 100) / 10} s for the page to finish loading`, started, DECISION_CLICK_REASON);
    return 'Waited.';
  },
});

function isDecisionMark(v: unknown): v is DecisionMark {
  return Boolean(v) && typeof v === 'object' && typeof (v as DecisionMark).n === 'number' && typeof (v as DecisionMark).label === 'string' && typeof (v as DecisionMark).role === 'string';
}

/** The browser's decision profile: what `LoopProfile.decision` is in a browser run whose host binds `ports.decision`. */
export const browserDecisionProfile: DecisionProfile<BrowserContext> = {
  round(ctx, input): DecisionRoundQuestions | null {
    // Only a round that looked at the page: no screenshot (vision off, no browser yet) or the desktop gives no marks to choose from.
    if (!input.observation.page) return null;
    const view = ctx.ext.state.view;
    if (!view || view.screen !== 'page' || view.marks.length === 0) return null;
    const lastTarget = isDecisionMark(input.lastTarget) ? input.lastTarget : null;
    const state = buildDecisionState({
      marks: view.marks,
      url: view.url,
      planItem: input.planItem,
      recentSteps: input.recent.map((r) => ({ tool: r.tool, ok: r.ok, mark: r.mark ?? null })),
      lastAction: input.lastAction ? { tool: input.lastAction.tool, target: lastTarget } : null,
    });
    return {
      state,
      next: d1NextMarkQuestion(view.marks, input.planItem),
      fits: fitsQuestion(),
      landed: input.lastAction ? d2LandedQuestion(input.lastAction) : null,
      pageType: d3PageTypeQuestion(),
      contentType: 'content',
      // A page still loading: wait, then look again. Every other page type (sign-in, banner, error, CAPTCHA) is the LLM's.
      pageRoutes: { loading: D1_WAIT },
      fitsMin: FITS_YES_MIN,
    };
  },
  action(ctx, optionId): DecisionRoutineAction<BrowserContext> | null {
    if (optionId === D1_SCROLL) return { kind: 'scroll', name: 'scroll', args: { dy: DECISION_SCROLL_DY } };
    if (optionId === D1_WAIT) return { kind: 'wait', name: DECISION_WAIT_TOOL, args: { ms: DECISION_WAIT_MS }, tool: decisionWait as never };
    if (!/^\d{1,5}$/.test(optionId)) return null;
    const n = Number(optionId);
    const raw = ctx.ext.state.marks.get(n);
    if (!raw) return null;
    const mark = parseDecisionMarks([raw])?.[0];
    // Checked again on the live mark: an option is acted on only while it is still a routine click.
    if (!mark || mark.n !== n || !routineMark(mark)) return null;
    return { kind: 'click', name: 'click_mark', args: { n, double: false, reason: DECISION_CLICK_REASON }, mark: n, target: mark };
  },
};
