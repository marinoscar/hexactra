// The browser's side of the decision gate (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "When it acts", "Never
// commit-class"). The harness owns the gate, the thresholds, the shuffling and the hand-back; this file gives it, through
// `LoopProfile.decision`, the round's state and questions (E62.4's fixed templates over the masked marks of the page the model was shown)
// and the routine action an option id maps to:
//   - a mark id → `click_mark` on that mark, only when it is still a routine mark (`routineMark`: never a field, a file chooser, a frame
//     from another site, a risky or never-click label); the reason the step carries is a fixed sentence, never page text;
//   - `scroll` → the run's own `scroll` tool, one screen down;
//   - `wait` → `wait`, a step the model is never offered: it waits a moment for the page to load, then the next round looks again.
// D3's page types start the behaviour that already exists for them (E62.10, #1405), only while D3 is live for the run:
//   - `loading` → the wait above;
//   - `banner` → a real click (`click_mark`, the extension's trusted click, E58.9) on the banner's OWN close control: the one routine mark
//     whose whole label is a close word (the interrupt handler's list, `OVERLAY_CLOSE_LABEL`). None, or more than one: the LLM's. A banner
//     over the next click's target is closed or scrolled past by the extension on that click, as for every click (E58.9);
//   - `sign_in` → the Knowledge Graph's learned sign-in routine (E59.1), through the host's own `signInPage` hook: bound only when the run
//     uses the Knowledge Graph and the owner has routines; the routine applies only on its site's sign-in page, once per run. It runs at
//     the next chunk boundary exactly as it does after a navigation, every action through `executeTool`. No hook, or it does not apply:
//     the LLM's;
//   - `content` → D1 goes on; `captcha` and `error` are always the LLM's.
// Every click (a D1 mark, a banner's close control) is read once more from the page just before it is sent (E62.11, `stillRoutine`): a
// control that submits a form or commits (`submitsOrCommits`) hands the round back to the LLM as commit-class, and nothing is clicked.
// There is no `select` option: the toolset has no routine tool that picks one of a list's own options on a mark (E62.11 leaves it out).
// It never maps anything to typing, a secret, an upload or a navigation. The gates run on the chosen action exactly as on the LLM's.
import { z } from 'zod';

import { defineRunnerTool, STOPPED_TEXT, type DecisionProfile, type DecisionRoundQuestions, type DecisionRoutineAction } from '@marinoscar/hexactra-agent';
import type { BrowserContext } from '../context';
import { parseDecisionMarks, type DecisionMark } from './marks';
import { buildDecisionState, D1_SCROLL, D1_WAIT, d1NextMarkQuestion, d2LandedQuestion, d3PageTypeQuestion, fitsQuestion, FITS_YES_MIN } from './questions';
import { routineMark, submitsOrCommits } from './routine';
import { OVERLAY_CLOSE_LABEL } from '../surface/interrupts/overlay';
import { describeTarget } from '../page';
import { markCenter, type ScreenMark } from '../vision';
import type { TargetFacts } from '../policy';

/** How far a decision-model scroll goes: about one screen. */
export const DECISION_SCROLL_DY = 600;
/** How long a decision-model wait lasts. */
export const DECISION_WAIT_MS = 2_000;
/** The reason a decision-model click carries (the step's reasoning): fixed, never page or model text. */
export const DECISION_CLICK_REASON = 'A routine step of the current plan item, chosen by the decision model.';
/** The name of the decision model's wait step. */
export const DECISION_WAIT_TOOL = 'wait';
/** D3's routes (E62.10): ids we built for the gate's routing, never offered to the model as an option. */
export const D3_CLOSE_BANNER = 'close_banner';
export const D3_SIGN_IN_ROUTINE = 'sign_in_routine';
/** The reason a banner close carries: fixed, never page or model text. */
export const DECISION_BANNER_REASON = 'Close the banner over the page with its own close control (the decision model read the page as a banner).';

/** The banner's own close control among the live marks: the one routine mark whose whole label is a close word, or null (none, or several). */
export function bannerCloseMark(marks: readonly DecisionMark[]): DecisionMark | null {
  const closes = marks.filter((m) => routineMark(m) && OVERLAY_CLOSE_LABEL.test(m.label.trim()));
  return closes.length === 1 ? closes[0]! : null;
}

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

/**
 * Just before a decision-model click (E62.11): the control under the mark's centre, as the page reports it (the risk gate's own describe
 * script, not an action: no step), or the mark's own facts when the page cannot say. False when it submits a form or commits.
 */
export async function clickStillRoutine(ctx: BrowserContext, n: number): Promise<boolean> {
  const live: ScreenMark | undefined = ctx.ext.state.marks.get(n);
  if (!live) return false;
  const { x, y } = markCenter(live);
  const described = await describeTarget(ctx, { x, y });
  const facts: TargetFacts = described ?? { label: live.name ?? live.text ?? null, role: live.role ?? null, tag: live.tag ?? null, inputType: live.type ?? null };
  return !submitsOrCommits(facts);
}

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
      // The existing behaviour of each page type (E62.10): a page still loading waits, a banner is closed with its own close control, a
      // sign-in page starts the learned routine. Error and CAPTCHA are the LLM's.
      pageRoutes: { loading: D1_WAIT, banner: D3_CLOSE_BANNER, sign_in: D3_SIGN_IN_ROUTINE },
      fitsMin: FITS_YES_MIN,
    };
  },
  action(ctx, optionId): DecisionRoutineAction<BrowserContext> | null {
    if (optionId === D1_SCROLL) return { kind: 'scroll', name: 'scroll', args: { dy: DECISION_SCROLL_DY } };
    if (optionId === D1_WAIT) return { kind: 'wait', name: DECISION_WAIT_TOOL, args: { ms: DECISION_WAIT_MS }, tool: decisionWait as never };
    if (optionId === D3_CLOSE_BANNER) {
      const raw = ctx.ext.state.view?.marks ?? [];
      const close = bannerCloseMark(parseDecisionMarks(raw) ?? []);
      if (!close) return null;
      // Checked on the live mark, as a D1 click is.
      const live = ctx.ext.state.marks.get(close.n);
      const mark = live ? parseDecisionMarks([live])?.[0] : null;
      if (!mark || mark.n !== close.n || !routineMark(mark)) return null;
      return { kind: 'click', name: 'click_mark', args: { n: close.n, double: false, reason: DECISION_BANNER_REASON }, mark: close.n, target: mark, stillRoutine: (c) => clickStillRoutine(c, close.n) };
    }
    if (optionId === D3_SIGN_IN_ROUTINE) {
      const hook = ctx.ext.hooks.signInPage;
      if (!hook) return null;
      return { kind: 'start', name: D3_SIGN_IN_ROUTINE, args: null, start: async () => (await hook().catch(() => null)) !== null };
    }
    if (!/^\d{1,5}$/.test(optionId)) return null;
    const n = Number(optionId);
    const raw = ctx.ext.state.marks.get(n);
    if (!raw) return null;
    const mark = parseDecisionMarks([raw])?.[0];
    // Checked again on the live mark: an option is acted on only while it is still a routine click.
    if (!mark || mark.n !== n || !routineMark(mark)) return null;
    return { kind: 'click', name: 'click_mark', args: { n, double: false, reason: DECISION_CLICK_REASON }, mark: n, target: mark, stillRoutine: (c) => clickStillRoutine(c, n) };
  },
};
