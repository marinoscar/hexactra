// The decision gate (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "When it acts", "Back to the LLM", "Shadow
// first"; threat model console/docs/security-decision-model.md; white paper §7.2). A pre-round step of `runLoop`, before the LLM call, that
// runs ONLY while the host binds `ports.decision` (a run whose snapshot says `decision_model` or `compare`) and the toolset gives
// `profile.decision`. Without them nothing here is called and the loop is byte-identical.
//
// One round:
//   1. Eligible? A plan item in progress; the start tier (not escalated, not on the capable model); not a benchmark baseline; fewer than
//      DECISION_STREAK_MAX decision-model steps in a row; the last decision-model step landed; no stall since the LLM last updated the plan;
//      nothing the LLM must read this round (a nudge, a warning, the owner's chat guidance, a step of unknown outcome, a confirmation in
//      progress); and the administrator's kill switch on (read every round). Stop and Pause are the loop's own checks, made before this.
//   2. One call: D1 in two shuffled orders, its companion yes/no, D2 (when there was a last action) and D3, from the toolset's fixed
//      templates. A call that fails is null: logged, counted, and the round goes to the LLM.
//   3. The rules: D2 yes for the last decision-model step; D3 ordinary content, or a page type the toolset routes to an existing behaviour
//      (E62.10: a `loading` page to the wait, a banner to its own close control, a sign-in page to the learned sign-in routine); D1 not
//      "none", both orders agreeing, the companion's yes ≥ 0.7, p ≥ the version's τ; the option a routine action of the run, never commit-class.
//   4. Live only for points the snapshot marks live AND a version whose thresholds are calibrated (not provisional) for that point
//      (`isPointCalibrated`); otherwise shadow: recorded, the LLM decides.
//   5. Acting runs the action through `executeTool` (Stop, Pause, the gates, the span, the step row). An action that would open an intent
//      (commit-class) is refused before anything is sent, and the round goes to the LLM.
// No gate reads an answer; the answer reader accepts only an id from the offered set; no page or model text becomes an option id.
import { NONE_OPTION_ID, type DecisionAnswer, type DecisionChoiceQuestion, type DecisionQuestion, type DecisionResult, type DecisionYesNoQuestion } from './ports/decision';
import { DECISION_ASK_TIMEOUT_MS, type DecisionGatePort, type DecisionHandBack, type DecisionPoint, type DecisionRecord, type DecisionRecordPoint } from './ports/decision-gate';
import { offeredValues, readAnswer, safeAsk, shuffledIds, shuffleOptions } from './decision';
import { DECISION_SHADOW_TAU, DECISION_YES_MIN, decisionThresholdsFor, isPointCalibrated, type DecisionThresholds } from './decision-thresholds';
import { executeTool } from './execute-tool';
import type { LoopProfile, Observation } from './loop-profile';
import { currentPlanItem } from './plan';
import type { AnyContext } from './run-context';
import type { RunnerTool } from './tool-def';
import type { DecisionMemory, HarnessMemory } from './types';

/** Decision-model steps in a row before one LLM round (the decision record's 6). */
export const DECISION_STREAK_MAX = 6;
/** Most steps the state lists. */
const RECENT_MAX = 5;

/** An action as the state names it: a tool name and a mark number, whether it worked; never page text. */
export interface DecisionLastAction {
  tool: string;
  mark?: number | null;
  ok: boolean | null;
}

/** What the gate hands the toolset to build a round's questions. */
export interface DecisionRoundInput {
  /** The plan item in progress: the LLM's own words (data). */
  planItem: string;
  /** The last action of the run (D2 asks about it), or null. */
  lastAction: DecisionLastAction | null;
  /** What the toolset handed back with the last decision-model action (`DecisionRoutineAction.target`), when this job ran it. Opaque. */
  lastTarget: unknown;
  /** The actions before the last one, oldest first. */
  recent: DecisionLastAction[];
  observation: Observation;
}

/** A round's state and questions, from the toolset's fixed templates. */
export interface DecisionRoundQuestions {
  /** The state every question is asked about (masked, page text quoted between fixed lines). */
  state: string;
  /** D1: the next routine action. Null: the page has no routine option. */
  next: DecisionChoiceQuestion | null;
  /** D1's companion yes/no. */
  fits: DecisionYesNoQuestion | null;
  /** D2: did the last action land? Null without a last action. */
  landed: DecisionYesNoQuestion | null;
  /** D3: the page type. */
  pageType: DecisionChoiceQuestion | null;
  /** D3's value for an ordinary page, the only one on which D1 may act. */
  contentType: string;
  /** D3 values routed to a routine action (`loading` → the wait option id). Any other non-content value hands back. */
  pageRoutes: Readonly<Record<string, string>>;
  /** The companion's yes band (default {@link DECISION_YES_MIN}). */
  fitsMin?: number;
}

/**
 * A routine action an option maps to. `start` (E62.10) starts an existing behaviour of the host instead of running one tool (the learned
 * sign-in routine, which runs at the next chunk boundary with every action through `executeTool`, exactly as it does after a navigation).
 */
export interface DecisionRoutineAction<C extends AnyContext = AnyContext> {
  kind: 'click' | 'scroll' | 'wait' | 'start';
  /** The tool's name: the run's own tool of that name is used (one the run is offered). */
  name: string;
  args: unknown;
  /** Only for `wait`, a step the model is never offered: the tool itself, run through `executeTool` like any other. */
  tool?: RunnerTool<C>;
  /** The mark it clicks, for the next round's D2. */
  mark?: number | null;
  /** Handed back as `lastTarget` next round (what the click was on, as the previous page showed it). Kept in this job only. */
  target?: unknown;
  /** Only for `start`: starts the behaviour; true when it applied and will run. Must not throw (a throw is false). It runs no tool itself. */
  start?: (ctx: C) => Promise<boolean>;
  /**
   * E62.11: read just before a live action is run (a read of the page, never an action): false when the target turned out to submit a
   * form or commit. The round then goes to the LLM as `commit_class` and nothing is sent. A throw is false. Only asked when acting live.
   */
  stillRoutine?: (ctx: C) => Promise<boolean>;
}

/** What a toolset gives the gate (`LoopProfile.decision`): its fixed templates and its mapping from an option to a routine action. */
export interface DecisionProfile<C extends AnyContext = AnyContext> {
  /** The round's state and questions, or null when there is nothing to ask (no page, no marks). Must not throw (a throw is null). */
  round(ctx: C, input: DecisionRoundInput): DecisionRoundQuestions | null;
  /** The routine action for an option id we built, or null. Must not throw (a throw is null). */
  action(ctx: C, optionId: string): DecisionRoutineAction<C> | null;
}

/** What the loop does after the gate. */
export type DecisionRoundOutcome = 'acted' | 'llm' | 'halt';

/** What the loop tells the gate about this round. */
export interface DecisionRoundFacts {
  observation: Observation;
  /** Something the LLM must read this round (a nudge, a warning, the owner's chat guidance): the round is the LLM's. */
  llmMustRead: boolean;
}

/** Why a round is not eligible (for tests and the docs; never recorded as a row, since nothing was asked). */
export type DecisionIneligible = 'no_plan_item' | 'escalated' | 'baseline' | 'streak' | 'not_landed' | 'stall' | 'llm_must_read' | 'unknown_step' | 'confirmation' | 'kill_switch' | 'nothing_to_ask';

interface Volatile {
  recent: DecisionLastAction[];
  lastTarget: unknown;
  /** Set by the last gate call, for tests: why the round went to the LLM before asking. */
  ineligible: DecisionIneligible | null;
}
const volatile = new WeakMap<object, Volatile>();
function vol(ctx: AnyContext): Volatile {
  let v = volatile.get(ctx);
  if (!v) volatile.set(ctx, (v = { recent: [], lastTarget: undefined, ineligible: null }));
  return v;
}

/** The gate's state of this run, created on first use. */
export function decisionMemory(ctx: AnyContext): DecisionMemory {
  const memory = ctx.memory as HarnessMemory;
  return (memory.decision ??= { streak: 0, last: null, notLanded: false, stallPlanVersion: null, errors: 0 });
}

/** Why the last gate call sent the round to the LLM without asking, or null (it asked, acted, or was not called). For tests. */
export function lastDecisionIneligible(ctx: AnyContext): DecisionIneligible | null {
  return volatile.get(ctx)?.ineligible ?? null;
}

/**
 * A stall was signalled: no decision-model step until the LLM next updates the plan. Only with the port bound. When the stall came on
 * the decision model's own steps (its streak was running), it is a hand-back (E62.11): one log line for the LLM and one `stall` row in
 * `dm_decisions` (nothing was asked: no answer, no p). A stall on the LLM's own steps tells the LLM nothing new.
 */
export async function noteDecisionStall(ctx: AnyContext): Promise<void> {
  const gate = ctx.ports.decision;
  if (!gate) return;
  const memory = ctx.memory as HarnessMemory;
  const dm = decisionMemory(ctx);
  const onDecisionSteps = dm.streak > 0 && dm.last?.by === 'decision_model';
  const lastMark = dm.last?.mark ?? null;
  dm.stallPlanVersion = memory.plan?.version ?? 0;
  dm.streak = 0;
  if (!onDecisionSteps) return;
  memory.log.push(handBackLine('stall', { mark: lastMark }));
  const id = gate.identity ?? { backend: 'unknown', model: 'unknown', modelVersion: 'unknown' };
  await recordRows(ctx, gate, [{ round: memory.chunks, seq: ctx.state.seq + 1, point: 'd1', backend: id.backend, model: id.model, modelVersion: id.modelVersion, answer: null, p: null, agree: null, acted: false, handBack: 'stall', latencyMs: 0, live: gate.live.includes('d1'), tool: null }]);
}

/** The synchronous eligibility rules, in order; null when eligible. */
export function decisionIneligible(ctx: AnyContext, gate: DecisionGatePort, llmMustRead: boolean): DecisionIneligible | null {
  const memory = ctx.memory as HarnessMemory;
  const dm = decisionMemory(ctx);
  if (!currentPlanItem(memory.plan)) return 'no_plan_item';
  if (ctx.tier !== ctx.startTier || memory.onCapableModel) return 'escalated';
  if (gate.baseline) return 'baseline';
  if (dm.streak >= DECISION_STREAK_MAX) return 'streak';
  if (dm.notLanded) return 'not_landed';
  if (dm.stallPlanVersion !== null && (memory.plan?.version ?? 0) <= dm.stallPlanVersion) return 'stall';
  if (llmMustRead) return 'llm_must_read';
  if (memory.unknownSteps?.length) return 'unknown_step';
  if (memory.pendingConfirmation || memory.confirmedTarget) return 'confirmation';
  return null;
}

/**
 * Runs the LLM round's bookkeeping around `call` (only with the port bound): the streak ends, and the last action the LLM's tools
 * recorded becomes the one the next round's D2 asks about. A failed landing (D2 "no", or a decision-model step that failed) is forgotten
 * only once the LLM has ACTED (E62.11): a round in which the LLM only reads or talks leaves the page as it was, so the decision model
 * still waits. (A stall waits for the LLM's next plan update instead, as the decision record says.)
 */
export async function aroundLlmRound<T>(ctx: AnyContext, call: () => Promise<T>): Promise<T> {
  if (!ctx.ports.decision) return call();
  const dm = decisionMemory(ctx);
  dm.streak = 0;
  const v = vol(ctx);
  const record = ctx.record;
  let last: DecisionLastAction | null = null;
  ctx.record = (kind, action, args, ok, ...rest) => {
    if (kind === 'action' && action) last = { tool: action, mark: null, ok };
    return record(kind, action, args, ok, ...rest);
  };
  try {
    return await call();
  } finally {
    ctx.record = record;
    if (last) {
      const l: DecisionLastAction = last;
      if (dm.last) v.recent = [...v.recent, { tool: dm.last.tool, mark: dm.last.mark, ok: dm.last.ok }].slice(-RECENT_MAX);
      dm.last = { tool: l.tool, mark: null, ok: l.ok, by: 'llm' };
      dm.notLanded = false;
      v.lastTarget = undefined;
    }
  }
}

interface Read {
  value: string | null;
  p: number | null;
}
function read(q: DecisionQuestion | null, result: Pick<DecisionResult, 'answers'> | null, id?: string): Read {
  if (!q || !result) return { value: null, p: null };
  const answer = result.answers.find((a) => a.id === (id ?? q.id));
  const value = readAnswer(id ? { ...q, id } : q, answer);
  return value === null ? { value: null, p: null } : { value, p: answer!.p };
}

/** The verdict of one round's answers, before liveness. */
interface Verdict {
  point: 'd1' | 'd3' | null;
  /** The option id to act on (a D1 option, or the route of a D3 page type). */
  option: string | null;
  handBack: DecisionHandBack | null;
  d1: { value: string | null; p: number | null; agree: boolean | null };
}

function judge(q: DecisionRoundQuestions, asked: { a: DecisionChoiceQuestion | null; b: DecisionChoiceQuestion | null }, result: DecisionResult | null, dm: DecisionMemory, tau: Pick<DecisionThresholds, 'd1' | 'd3'>): Verdict {
  const none: Verdict['d1'] = { value: null, p: null, agree: null };
  if (!result) return { point: null, option: null, handBack: 'no_answer', d1: none };
  const va = asked.a ? read(asked.a, result) : { value: null, p: null };
  const vb = asked.b ? read(asked.b, result) : { value: null, p: null };
  const d1 = va.value !== null && vb.value !== null ? { value: va.value, p: Math.min(va.p!, vb.p!), agree: va.value === vb.value } : none;
  // D2: the last decision-model step must have landed.
  if (dm.last?.by === 'decision_model' && q.landed) {
    const landed = read(q.landed, result);
    if (landed.value !== 'yes' || (landed.p ?? 0) < DECISION_YES_MIN) return { point: null, option: null, handBack: 'not_landed', d1 };
  }
  // D3: only an ordinary page lets D1 act; a page type with a route (a loading page → the wait) acts at the version's τ.
  if (q.pageType) {
    const page = read(q.pageType, result);
    if (page.value === null) return { point: null, option: null, handBack: 'no_answer', d1 };
    if (page.value !== q.contentType) {
      const route = q.pageRoutes[page.value];
      if (route && (page.p ?? 0) >= tau.d3) return { point: 'd3', option: route, handBack: null, d1 };
      return { point: null, option: null, handBack: 'page_type', d1 };
    }
  }
  if (!q.next) return { point: null, option: null, handBack: 'no_options', d1 };
  if (d1.value === null) return { point: null, option: null, handBack: 'no_answer', d1 };
  if (d1.value === NONE_OPTION_ID) return { point: null, option: null, handBack: 'none', d1 };
  if (!d1.agree) return { point: null, option: null, handBack: 'orders_disagree', d1 };
  const fits = read(q.fits, result);
  if (q.fits && (fits.value !== 'yes' || (fits.p ?? 0) < (q.fitsMin ?? DECISION_YES_MIN))) return { point: null, option: null, handBack: 'fits_low', d1 };
  if ((d1.p ?? 0) < tau.d1) return { point: null, option: null, handBack: 'low_p', d1 };
  return { point: 'd1', option: d1.value, handBack: null, d1 };
}

/** "[14]" for a mark's id, the id itself for scroll and wait: ids we built, never a label. */
const optionWords = (id: string): string => (/^\d{1,5}$/.test(id) ? `[${id}]` : id);

/** The two likeliest options of D1's first order, for the log line: only ids the question offered. */
function topTwo(q: DecisionChoiceQuestion, answer: DecisionAnswer | undefined): string[] {
  if (!answer) return [];
  const offered = new Set(offeredValues(q));
  return Object.entries(answer.dist)
    .filter(([id, p]) => offered.has(id) && id !== NONE_OPTION_ID && Number.isFinite(p))
    .sort((x, y) => y[1] - x[1])
    .slice(0, 2)
    .map(([id]) => optionWords(id));
}

/** The one log line the LLM reads after a live point handed back for uncertainty. */
export function unsureLine(p: number | null, options: string[]): string {
  const at = p === null ? '' : ` (p=${p.toFixed(2)})`;
  return options.length >= 2 ? `The decision model was unsure${at} between ${options[0]} and ${options[1]}.` : options.length === 1 ? `The decision model was unsure${at} about ${options[0]}.` : `The decision model was unsure${at}.`;
}
const UNSURE: ReadonlySet<DecisionHandBack> = new Set(['low_p', 'orders_disagree', 'fits_low', 'none']);

/** The hand-backs that tell the LLM why the round is its own (E62.11): one log line each, ids and numbers only, never a label. */
export type DecisionToldHandBack = 'low_p' | 'orders_disagree' | 'fits_low' | 'none' | 'commit_class' | 'not_landed' | 'stall';
const TOLD: ReadonlySet<DecisionHandBack> = new Set<DecisionHandBack>([...UNSURE, 'commit_class', 'not_landed', 'stall']);

/**
 * The one log line a live hand-back gives the LLM (E62.11), naming its reason: low p, the two orders disagreed, the choice did not fit
 * the plan item, none fitted, commit-class, a stall, or the last step did not land. Built from ids we made and numbers; never page or model
 * text. The uncertain ones keep the decision record's form ("The decision model was unsure (p=0.62) between [14] and [22].").
 */
export function handBackLine(reason: DecisionToldHandBack, x: { p?: number | null; options?: string[]; mark?: number | null } = {}): string {
  const mark = typeof x.mark === 'number' && Number.isInteger(x.mark) ? ` ([${x.mark}])` : '';
  switch (reason) {
    case 'low_p':
      return unsureLine(x.p ?? null, x.options ?? []).replace(/\.$/, ': its confidence was below its threshold.');
    case 'orders_disagree':
      return unsureLine(x.p ?? null, x.options ?? []).replace(/\.$/, ': it chose differently when the options were reordered.');
    case 'fits_low':
      return unsureLine(x.p ?? null, x.options ?? []).replace(/\.$/, ': it was not sure its choice fits the current plan item.');
    case 'none':
      return 'The decision model found no routine option that fits the current plan item.';
    case 'commit_class':
      return `The decision model left the next step${mark} to you: it submits a form or commits, which the decision model never does.`;
    case 'not_landed':
      return `The decision model's last step${mark} did not seem to land: look at the page and decide the next step.`;
    case 'stall':
      return `The decision model's steps${mark} made no progress on the page: it waits until you next update the plan.`;
  }
}

/**
 * One gate round. `acted`: the decision model's action ran through `executeTool` and the LLM is not called this round; `halt`: Stop or
 * Pause came in while asking (the loop's own checks take it from there); `llm`: the round is the LLM's. Never throws.
 */
export async function decisionRound<C extends AnyContext>(ctx: C, profile: LoopProfile<C>, facts: DecisionRoundFacts): Promise<DecisionRoundOutcome> {
  const gate = ctx.ports.decision;
  const hook = profile.decision;
  if (!gate || !hook) return 'llm';
  const v = vol(ctx);
  v.ineligible = null;
  try {
    return await gateRound(ctx, profile, hook, gate, facts, v);
  } catch {
    // The gate never fails a run: anything unexpected is an LLM round.
    decisionMemory(ctx).errors += 1;
    return 'llm';
  }
}

async function gateRound<C extends AnyContext>(ctx: C, profile: LoopProfile<C>, hook: DecisionProfile<C>, gate: DecisionGatePort, facts: DecisionRoundFacts, v: Volatile): Promise<DecisionRoundOutcome> {
  const { control } = ctx.ports;
  const memory = ctx.memory as HarnessMemory;
  const dm = decisionMemory(ctx);
  // Stop and Pause first: never a decision-model round once either is requested (the loop's checks take it).
  if (control.requested || control.pauseRequested) return 'halt';
  const why = decisionIneligible(ctx, gate, facts.llmMustRead);
  if (why) {
    v.ineligible = why;
    return 'llm';
  }
  let on = false;
  try {
    on = (await gate.enabled()) === true;
  } catch {
    on = false;
  }
  if (!on) {
    v.ineligible = 'kill_switch';
    return 'llm';
  }
  const item = currentPlanItem(memory.plan)!;
  const lastAction: DecisionLastAction | null = dm.last ? { tool: dm.last.tool, mark: dm.last.mark, ok: dm.last.ok } : null;
  let q: DecisionRoundQuestions | null = null;
  try {
    q = hook.round(ctx, { planItem: item.text, lastAction, lastTarget: dm.last?.by === 'decision_model' ? v.lastTarget : undefined, recent: [...v.recent], observation: facts.observation });
  } catch {
    q = null;
  }
  if (!q || (!q.next && !q.pageType)) {
    v.ineligible = 'nothing_to_ask';
    return 'llm';
  }
  // One call: D1 in two seeded orders, its companion, D2 and D3.
  const seed = `${ctx.run.id}:${memory.chunks}`;
  let a: DecisionChoiceQuestion | null = null;
  let b: DecisionChoiceQuestion | null = null;
  if (q.next) {
    const ids = shuffledIds(q.next.id);
    a = { ...shuffleOptions(q.next, `${seed}#a`), id: ids.a };
    b = { ...shuffleOptions(q.next, `${seed}#b`), id: ids.b };
    if (b.options.length > 1 && b.options.every((o, i) => o.id === a!.options[i]!.id)) b = { ...b, options: [...a.options].reverse() };
  }
  const questions: DecisionQuestion[] = [...(a && b ? [a, b] : []), ...(q.next && q.fits ? [q.fits] : []), ...(q.landed && lastAction ? [q.landed] : []), ...(q.pageType ? [q.pageType] : [])];
  const signal = AbortSignal.any([control.haltSignal, AbortSignal.timeout(gate.timeoutMs ?? DECISION_ASK_TIMEOUT_MS)]);
  const startedAt = ctx.ports.clock.now();
  const result = await safeAsk(gate.port, q.state, questions, signal);
  const latencyMs = result ? result.latencyMs : Math.max(0, ctx.ports.clock.now() - startedAt);
  // Stop or Pause while asking: nothing is acted on or recorded.
  if (control.requested || control.pauseRequested) return 'halt';
  if (!result) dm.errors += 1;
  const thresholds = result ? lookupThresholds(gate, result.backend, result.modelVersion) : null;
  const verdict = judge(q, { a, b }, result, dm, thresholds ?? { d1: DECISION_SHADOW_TAU, d3: DECISION_SHADOW_TAU });
  const livePoint = (p: DecisionPoint | null) => p !== null && gate.live.includes(p);
  const mapped = verdict.option !== null ? safeAction(hook, ctx, verdict.option) : null;
  const starts = mapped?.kind === 'start' && typeof mapped.start === 'function';
  const tool = mapped && !starts ? resolveTool(ctx, profile, mapped) : null;
  let handBack: DecisionHandBack | null = verdict.handBack;
  if (handBack === null && (!mapped || (!starts && !tool))) handBack = 'not_routine';
  if (handBack === null && tool && tool.commits === true) handBack = 'commit_class';
  if (handBack === null && !isPointCalibrated(thresholds, verdict.point)) handBack = 'not_calibrated';
  if (handBack === null && !livePoint(verdict.point)) handBack = 'shadow';

  let acted = false;
  let seq = ctx.state.seq + 1;
  if (handBack === null && mapped && starts) {
    // An existing behaviour (E62.10): it runs at the next chunk boundary, each action through `executeTool`. No D2 about it next round.
    let started = false;
    try {
      started = (await mapped.start!(ctx)) === true;
    } catch {
      started = false;
    }
    if (!started) handBack = 'not_routine';
    else {
      acted = true;
      dm.streak += 1;
      if (dm.last) v.recent = [...v.recent, { tool: dm.last.tool, mark: dm.last.mark, ok: dm.last.ok }].slice(-RECENT_MAX);
      dm.last = null;
      v.lastTarget = undefined;
    }
  } else if (handBack === null && mapped && tool && !(await stillRoutine(ctx, mapped))) {
    // E62.11: the page says the target submits a form or commits: nothing is sent, the LLM decides.
    handBack = 'commit_class';
  } else if (handBack === null && mapped && tool) {
    const ran = await runDecided(ctx, profile, tool, mapped);
    if (ran.commit) handBack = 'commit_class';
    else {
      acted = true;
      seq = ran.firstSeq ?? seq;
      dm.streak += 1;
      if (dm.last) v.recent = [...v.recent, { tool: dm.last.tool, mark: dm.last.mark, ok: dm.last.ok }].slice(-RECENT_MAX);
      dm.last = { tool: mapped.name, mark: mapped.mark ?? null, ok: ran.ok, by: 'decision_model' };
      dm.notLanded = ran.ok === false;
      v.lastTarget = mapped.target;
    }
  }
  // A live hand-back tells the LLM why, in one line of ids and numbers (E62.11): uncertainty and commit-class when D1 (or the point that
  // would have acted) is live; a failed landing after a step the decision model took (which only a live point takes).
  const lastWasDecision = dm.last?.by === 'decision_model';
  if (!acted && handBack && TOLD.has(handBack)) {
    const told = handBack as DecisionToldHandBack;
    if (UNSURE.has(told) && livePoint('d1') && a) memory.log.push(handBackLine(told, { p: verdict.d1.p, options: topTwo(a, result?.answers.find((x) => x.id === a!.id)) }));
    else if (told === 'commit_class' && livePoint(verdict.point) && isPointCalibrated(thresholds, verdict.point)) memory.log.push(handBackLine(told, { mark: mapped?.mark ?? null }));
    else if (told === 'not_landed' && lastWasDecision) memory.log.push(handBackLine(told, { mark: dm.last?.mark ?? null }));
  }
  if (!acted && handBack === 'not_landed') dm.notLanded = true;
  const identity = result ?? { backend: gate.identity?.backend ?? 'unknown', model: gate.identity?.model ?? 'unknown', modelVersion: gate.identity?.modelVersion ?? 'unknown', answers: [] };
  await recordRows(ctx, gate, rows({ round: memory.chunks, seq, q, a, result: identity, verdict, acted, handBack, latencyMs, livePoint, tool: mapped?.name ?? null, landedAsked: Boolean(q.landed && lastAction) }));
  return acted ? 'acted' : 'llm';
}

/** The version's row through the gate's lookup (the calibrated table by default); null on any error. */
function lookupThresholds(gate: DecisionGatePort, backend: string, modelVersion: string): DecisionThresholds | null {
  try {
    return (gate.thresholds ?? decisionThresholdsFor)(backend, modelVersion) ?? null;
  } catch {
    return null;
  }
}

/** E62.11: the action's last read of the page before it runs; no check is routine, a throw is not. */
async function stillRoutine<C extends AnyContext>(ctx: C, action: DecisionRoutineAction<C>): Promise<boolean> {
  if (typeof action.stillRoutine !== 'function') return true;
  try {
    return (await action.stillRoutine(ctx)) === true;
  } catch {
    return false;
  }
}

function safeAction<C extends AnyContext>(hook: DecisionProfile<C>, ctx: C, option: string): DecisionRoutineAction<C> | null {
  try {
    const a = hook.action(ctx, option);
    return a && (a.kind === 'click' || a.kind === 'scroll' || a.kind === 'wait' || a.kind === 'start') ? a : null;
  } catch {
    return null;
  }
}

/** The run's own tool of that name (one it is offered); for `wait` only, the toolset's own step. Never a tool that runs other tools. */
function resolveTool<C extends AnyContext>(ctx: C, profile: LoopProfile<C>, action: DecisionRoutineAction<C>): RunnerTool<C> | null {
  const offered = profile.registry.list(ctx).find((t) => t.name === action.name) ?? null;
  const tool = offered ?? (action.kind === 'wait' && action.tool && action.tool.name === action.name ? action.tool : null);
  if (!tool || tool.runsTools) return null;
  return tool;
}

/**
 * Runs the decided action through `executeTool`. An intent the action would open (a commit-class step) is refused before anything is sent:
 * nothing is recorded and the round goes to the LLM.
 */
async function runDecided<C extends AnyContext>(ctx: C, profile: LoopProfile<C>, tool: RunnerTool<C>, action: DecisionRoutineAction<C>): Promise<{ commit: boolean; ok: boolean | null; firstSeq: number | null }> {
  const out = { commit: false, ok: null as boolean | null, firstSeq: null as number | null };
  const record = ctx.record;
  const openIntent = ctx.openIntent;
  ctx.record = async (kind, act, args, ok, ...rest) => {
    const before = ctx.state.seq;
    await record(kind, act, args, ok, ...rest);
    if (kind === 'action') {
      out.firstSeq ??= before + 1;
      out.ok = out.ok === false ? false : ok;
    }
  };
  ctx.openIntent = async () => {
    out.commit = true;
    return null;
  };
  ctx.state.reply = undefined;
  try {
    await executeTool(ctx, tool, action.args, profile.pipeline);
  } finally {
    ctx.record = record;
    ctx.openIntent = openIntent;
    ctx.state.reply = undefined;
  }
  return out;
}

async function recordRows(ctx: AnyContext, gate: DecisionGatePort, list: DecisionRecord[]): Promise<void> {
  if (!list.length) return;
  try {
    await gate.record(list);
  } catch {
    // The record is a side channel: a store that is down never changes the run.
  }
}

function rows(x: { round: number; seq: number; q: DecisionRoundQuestions; a: DecisionChoiceQuestion | null; result: Pick<DecisionResult, 'backend' | 'model' | 'modelVersion' | 'answers'>; landedAsked: boolean; verdict: Verdict; acted: boolean; handBack: DecisionHandBack | null; latencyMs: number; livePoint: (p: DecisionPoint | null) => boolean; tool: string | null }): DecisionRecord[] {
  const base = { round: x.round, seq: x.seq, backend: x.result.backend, model: x.result.model, modelVersion: x.result.modelVersion, latencyMs: Math.round(x.latencyMs), handBack: x.acted ? null : x.handBack };
  const out: DecisionRecord[] = [];
  const one = (point: DecisionRecordPoint, live: DecisionPoint, r: Read, extra: Partial<DecisionRecord> = {}) =>
    out.push({ ...base, point, answer: r.value, p: r.p, agree: null, acted: false, live: x.livePoint(live), tool: null, ...extra });
  if (x.a) one('d1', 'd1', { value: x.verdict.d1.value, p: x.verdict.d1.p }, { agree: x.verdict.d1.agree, acted: x.acted && x.verdict.point === 'd1', tool: x.verdict.point === 'd1' ? x.tool : null });
  if (x.a && x.q.fits) one('fits', 'd1', read(x.q.fits, x.result));
  if (x.q.landed && x.landedAsked) one('d2', 'd2', read(x.q.landed, x.result));
  if (x.q.pageType) one('d3', 'd3', read(x.q.pageType, x.result), { acted: x.acted && x.verdict.point === 'd3', tool: x.verdict.point === 'd3' ? x.tool : null });
  return out;
}
