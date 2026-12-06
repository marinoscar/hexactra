// E62.9 (#1404): the decision gate in the loop, with the fake decision port.
// - Without `ports.decision` the toolset's hook is never called and the run is the same run.
// - Shadow (no live point) asks and records, and changes nothing the LLM or the fabric sees.
// - Live D1 acts through `executeTool` and the LLM is not called for that round; each eligibility rule and each hand-back reason sends the
//   round to the LLM; at most DECISION_STREAK_MAX steps in a row; a throwing or null port is an LLM round; Stop between decision-model steps
//   ends the run before the next one; a commit-class action is never run.
import { z } from 'zod';

import { defineRunnerTool, planTool, type DecisionProfile, type DecisionRoundInput, type DecisionRoundQuestions, type HarnessMemory, type LoopProfile, type RunContext } from '../src';
import { decisionIneligible, DECISION_STREAK_MAX, handBackLine, lastDecisionIneligible, runLoop } from '../src/engine';
import type { DecisionGatePort, DecisionPoint, DecisionPort, DecisionRecord } from '../src/ports';
import { FakeDecisionPort, fakeRun, ScriptedModel, TEST_DECISION_THRESHOLDS, textProfile } from '../src/testing';

type Ctx = RunContext<HarnessMemory, Record<string, never>>;

const fired: string[] = [];
const clickMark = defineRunnerTool({
  name: 'click_mark',
  group: 'browser',
  description: 'Click a mark.',
  parameters: z.object({ n: z.number().int(), double: z.boolean(), reason: z.string() }),
  execute: async (ctx: Ctx, { n }) => {
    fired.push(`click ${n}`);
    await ctx.record('action', 'click_at', { mark: n }, true, `clicked ${n}`, Date.now());
    return 'ok';
  },
});
const scroll = defineRunnerTool({
  name: 'scroll',
  group: 'browser',
  description: 'Scroll.',
  parameters: z.object({ dy: z.number().int() }),
  execute: async (ctx: Ctx, { dy }) => {
    fired.push(`scroll ${dy}`);
    await ctx.record('action', 'scroll', { dy }, true, 'scrolled', Date.now());
    return 'ok';
  },
});
/** A click the page reports as a commitment: the action opens an intent before it is sent (as `act` does for a gated target). */
const commitClick = defineRunnerTool({
  name: 'press',
  group: 'browser',
  description: 'Press a control.',
  parameters: z.object({ n: z.number().int() }),
  execute: async (ctx: Ctx, { n }) => {
    const intent = await ctx.openIntent('click_at', { mark: n }, { label: 'Pay now' } as never);
    if (intent === null) return 'not sent';
    fired.push(`press ${n}`);
    await ctx.record('action', 'click_at', { mark: n }, true, `pressed ${n}`, Date.now(), undefined, undefined, intent);
    return 'ok';
  },
});
const payTool = defineRunnerTool({
  name: 'pay',
  group: 'browser',
  commits: true,
  description: 'Pay.',
  parameters: z.object({}),
  execute: async (ctx: Ctx) => {
    fired.push('pay');
    await ctx.record('action', 'click', { pay: true }, true, 'paid', Date.now());
    return 'ok';
  },
});
const waitTool = defineRunnerTool({
  name: 'wait',
  group: 'browser',
  description: 'Wait.',
  parameters: z.object({ ms: z.number().int() }),
  execute: async (ctx: Ctx, { ms }) => {
    fired.push(`wait ${ms}`);
    await ctx.record('action', 'wait', { ms }, true, 'waited', Date.now());
    return 'ok';
  },
});
const finish = defineRunnerTool({
  name: 'finish',
  group: 'control',
  description: 'End the run.',
  parameters: z.object({ success: z.boolean(), result: z.string() }),
  execute: async (ctx: Ctx, { success, result }) => {
    ctx.state.finished = { success, result };
    ctx.state.stop = 'finish';
    await ctx.record('finish', null, null, success, result, Date.now());
    return 'Finished.';
  },
});
const tools = [clickMark as never, scroll as never, commitClick as never, payTool as never, planTool as never, finish as never];

const PLAN = ['plan', { items: [{ id: null, text: 'Open the bills page', status: 'doing' }, { id: null, text: 'Download the bill', status: null }], update: null }] as const;
const FINISH = ['finish', { success: true, result: 'Done.' }] as const;
const DONE = ['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }, { id: 'p2', status: 'done', note: null }] }] as const;

/** The toolset's hook: marks 1–9, scroll and wait; option 50 maps to a commit tool, 51 to an action that opens an intent, 77 to nothing. */
function hook(onRound?: (input: DecisionRoundInput) => void): DecisionProfile<Ctx> & { rounds: DecisionRoundInput[] } {
  const rounds: DecisionRoundInput[] = [];
  return {
    rounds,
    round: (_ctx, input): DecisionRoundQuestions => {
      rounds.push(input);
      onRound?.(input);
      return {
        state: 'STATE (fixed template)',
        next: { id: 'd1_next', kind: 'choice', prompt: 'Which option?', options: [...[1, 2, 3, 4, 5, 6, 7, 8, 9, 50, 51, 77].map((n) => ({ id: String(n), label: `Mark ${n}` })), { id: 'scroll', label: 'Scroll' }, { id: 'wait', label: 'Wait' }], allowNone: true },
        fits: { id: 'd1_fits', kind: 'yesno', prompt: 'Fits?' },
        landed: input.lastAction ? { id: 'd2_landed', kind: 'yesno', prompt: 'Landed?' } : null,
        pageType: { id: 'd3_page_type', kind: 'choice', prompt: 'Type?', options: ['content', 'loading', 'sign_in'].map((id) => ({ id, label: id })) },
        contentType: 'content',
        pageRoutes: { loading: 'wait' },
      };
    },
    action: (_ctx, id) => {
      if (id === 'scroll') return { kind: 'scroll', name: 'scroll', args: { dy: 600 } };
      if (id === 'wait') return { kind: 'wait', name: 'wait', args: { ms: 2000 }, tool: waitTool as never };
      if (id === '50') return { kind: 'click', name: 'pay', args: {} };
      if (id === '51') return { kind: 'click', name: 'press', args: { n: 51 } };
      if (id === '77') return null;
      return /^\d+$/.test(id) ? { kind: 'click', name: 'click_mark', args: { n: Number(id), double: false, reason: 'routine' }, mark: Number(id) } : null;
    },
  };
}

/** A confident answer for every question; `d1` picks the mark. */
function confident(d1 = '3', extra: Partial<Record<string, { value: string; p?: number }>> = {}): FakeDecisionPort {
  return new FakeDecisionPort({
    backend: 'openai',
    model: 'gpt-6-luna',
    modelVersion: 'gpt-6-luna',
    latencyMs: 120,
    answers: { d1_next: { value: d1, p: 0.97 }, d1_fits: { value: 'yes', p: 0.95 }, d2_landed: { value: 'yes', p: 0.95 }, d3_page_type: { value: 'content', p: 0.97 }, ...(extra as Record<string, { value: string; p?: number }>) },
  });
}

function gateOf(port: DecisionPort, live: DecisionPoint[] = [], extra: Partial<DecisionGatePort> = {}) {
  const rows: DecisionRecord[] = [];
  const state = { on: true, reads: 0 };
  const gate: DecisionGatePort = {
    port,
    live,
    enabled: async () => {
      state.reads += 1;
      return state.on;
    },
    record: (r) => void rows.push(...r),
    // E62.10: a live point acts only on a calibrated (non-provisional) row; the production rows are provisional until E62.7.
    thresholds: TEST_DECISION_THRESHOLDS,
    ...extra,
  };
  return { gate, rows, state };
}

function setup(scripts: ConstructorParameters<typeof ScriptedModel>[0], gate?: DecisionGatePort, h: DecisionProfile<Ctx> | null = hook()) {
  fired.length = 0;
  const run = fakeRun({ model: new ScriptedModel(scripts), ports: gate ? { decision: gate } : {} });
  const profile: LoopProfile<Ctx> = { ...textProfile<Ctx>(tools), ...(h ? { decision: h } : {}) };
  return { run, profile, ctx: run.ctx as Ctx };
}

const stepsOf = (run: ReturnType<typeof fakeRun>) => run.store.rows().map((r) => ({ seq: r.seq, kind: r.kind, action: r.action, args: r.args, ok: r.ok, summary: r.summary }));
const inputsOf = (run: ReturnType<typeof fakeRun>) => run.model.requests.map((r) => r.input);

describe('without ports.decision (every Standard run)', () => {
  it('the hook is never called and the run is the same run', async () => {
    const scripts = () => [[PLAN, ['click_mark', { n: 1, double: false, reason: 'x' }]], [['click_mark', { n: 2, double: false, reason: 'x' }]], [DONE, FINISH]] as never;
    const plain = setup(scripts(), undefined, null);
    const outPlain = await runLoop(plain.ctx, plain.profile as never);
    const firedPlain = [...fired];
    const h = hook();
    const withHook = setup(scripts(), undefined, h);
    expect(await runLoop(withHook.ctx, withHook.profile as never)).toBe(outPlain);
    expect(h.rounds).toHaveLength(0);
    expect(fired).toEqual(firedPlain);
    expect(stepsOf(withHook.run)).toEqual(stepsOf(plain.run));
    expect(inputsOf(withHook.run)).toEqual(inputsOf(plain.run));
    expect(withHook.ctx.memory.decision).toBeUndefined();
  });
});

describe('shadow (no live point): asked and recorded, the LLM still decides', () => {
  it('produces the same actions, steps and model inputs as off, and records each question', async () => {
    const scripts = () => [[PLAN, ['click_mark', { n: 1, double: false, reason: 'x' }]], [['click_mark', { n: 2, double: false, reason: 'x' }]], [['scroll', { dy: 300 }]], [DONE, FINISH]] as never;
    const off = setup(scripts(), undefined, null);
    const outOff = await runLoop(off.ctx, off.profile as never);
    const firedOff = [...fired];
    const fake = confident('3');
    const { gate, rows } = gateOf(fake, []);
    const shadow = setup(scripts(), gate);
    expect(await runLoop(shadow.ctx, shadow.profile as never)).toBe(outOff);
    expect(fired).toEqual(firedOff);
    expect(stepsOf(shadow.run)).toEqual(stepsOf(off.run));
    expect(inputsOf(shadow.run)).toEqual(inputsOf(off.run));
    // Asked on every round with a plan item in progress (rounds 2, 3 and 4), never acted.
    expect(fake.calls).toHaveLength(3);
    expect(rows.every((r) => !r.acted && !r.live)).toBe(true);
    const d1 = rows.filter((r) => r.point === 'd1');
    expect(d1.map((r) => [r.round, r.answer, r.p, r.agree, r.handBack, r.tool])).toEqual([
      [2, '3', 0.97, true, 'shadow', 'click_mark'],
      [3, '3', 0.97, true, 'shadow', 'click_mark'],
      [4, '3', 0.97, true, 'shadow', 'click_mark'],
    ]);
    expect(new Set(rows.map((r) => r.point))).toEqual(new Set(['d1', 'fits', 'd2', 'd3']));
    expect(rows[0]).toMatchObject({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 120 });
    // The state is never part of a record.
    expect(JSON.stringify(rows)).not.toContain('STATE');
  });

  it('one call per round: D1 twice in two orders, the companion, D2 after an action and D3', async () => {
    const fake = confident('3');
    const { gate } = gateOf(fake, []);
    const s = setup([[PLAN, ['click_mark', { n: 1, double: false, reason: 'x' }]], [DONE, FINISH]] as never, gate);
    await runLoop(s.ctx, s.profile as never);
    expect(fake.calls).toHaveLength(1);
    const ids = fake.calls[0]!.questions.map((q) => q.id);
    expect(ids).toEqual(['d1_next#a', 'd1_next#b', 'd1_fits', 'd2_landed', 'd3_page_type']);
    const [a, b] = fake.calls[0]!.questions as { options: { id: string }[] }[];
    expect(a!.options.map((o) => o.id)).not.toEqual(b!.options.map((o) => o.id));
    expect([...a!.options.map((o) => o.id)].sort()).toEqual([...b!.options.map((o) => o.id)].sort());
  });
});

describe('live D1', () => {
  it('acts through executeTool; the LLM is not called for that round; the row names the step', async () => {
    let n = 0;
    const fake = confident('3');
    const h = hook(() => void fake.answer('d1_next', { value: String(++n), p: 0.97 }));
    const { gate, rows } = gateOf(fake, ['d1']);
    // The gate pipeline sees the decision model's click, as it sees the LLM's.
    const seen: string[] = [];
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate, h);
    const pipelineRun = s.profile.pipeline.run.bind(s.profile.pipeline);
    s.profile.pipeline.run = async (c, tool, args) => {
      seen.push(tool.name);
      return pipelineRun(c, tool, args);
    };
    await runLoop(s.ctx, s.profile as never);
    expect(seen.filter((x) => x === 'click_mark')).toHaveLength(6);
    // LLM (plan), six decision-model clicks, then the LLM again (the 6-in-a-row limit): it finishes.
    expect(fired).toEqual(['click 1', 'click 2', 'click 3', 'click 4', 'click 5', 'click 6']);
    expect(s.run.model.requests).toHaveLength(2);
    expect(DECISION_STREAK_MAX).toBe(6);
    expect(lastDecisionIneligible(s.ctx)).toBe('streak');
    const acted = rows.filter((r) => r.acted);
    expect(acted).toHaveLength(6);
    expect(acted.every((r) => r.point === 'd1' && r.live && r.handBack === null && r.tool === 'click_mark')).toBe(true);
    // Each acted row's seq is the step the decision model ran.
    const steps = s.run.store.rows();
    for (const r of acted) expect(steps.find((x) => x.seq === r.seq)).toMatchObject({ action: 'click_at', args: { mark: Number(r.answer) } });
    expect(s.ctx.memory.decision).toMatchObject({ streak: 0, notLanded: false });
  });

  it('scroll maps to the run\'s scroll tool; a D3 loading page waits only when d3 is live', async () => {
    const fake = confident('scroll');
    const { gate } = gateOf(fake, ['d1']);
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate, hook());
    // One decision-model scroll, then the LLM (an unchanged answer would repeat: stop after one by turning the switch off).
    let first = true;
    gate.enabled = async () => {
      const on = first;
      first = false;
      return on;
    };
    await runLoop(s.ctx, s.profile as never);
    expect(fired).toEqual(['scroll 600']);

    const loading = confident('3', { d3_page_type: { value: 'loading', p: 0.95 } });
    const shadowD3 = gateOf(loading, ['d1']);
    const t = setup([[PLAN], [DONE, FINISH]] as never, shadowD3.gate, hook());
    await runLoop(t.ctx, t.profile as never);
    expect(fired).toEqual([]);
    expect(shadowD3.rows.filter((r) => r.point === 'd3').map((r) => r.handBack)).toEqual(['shadow']);

    const liveD3 = gateOf(confident('3', { d3_page_type: { value: 'loading', p: 0.95 } }), ['d1', 'd3']);
    let once = true;
    liveD3.gate.enabled = async () => {
      const on = once;
      once = false;
      return on;
    };
    const u = setup([[PLAN], [DONE, FINISH]] as never, liveD3.gate, hook());
    await runLoop(u.ctx, u.profile as never);
    expect(fired).toEqual(['wait 2000']);
    expect(liveD3.rows.find((r) => r.point === 'd3')).toMatchObject({ acted: true, tool: 'wait', handBack: null });
  });
});

/** Runs plan → (one gated round) → finish, and returns what the gate did on its round. */
async function oneRound(port: DecisionPort, live: DecisionPoint[] = ['d1'], prep?: (ctx: Ctx) => void, extra: Partial<DecisionGatePort> = {}) {
  const { gate, rows, state } = gateOf(port, live, extra);
  const s = setup([[PLAN], [DONE, FINISH]] as never, gate);
  // Only the round after the plan is set is looked at.
  const original = s.profile.decision!;
  let asked = 0;
  s.profile.decision = {
    round: (c, i) => (asked++ ? null : original.round(c, i)),
    action: (c, id) => original.action(c, id),
  };
  if (prep) prep(s.ctx);
  await runLoop(s.ctx, s.profile as never);
  return { rows, fired: [...fired], requests: s.run.model.requests.length, ctx: s.ctx, log: s.ctx.memory.log, state, asked };
}

describe('every hand-back reason sends the round to the LLM', () => {
  const cases: [string, () => DecisionPort, string][] = [
    ['low p', () => confident('3', { d1_next: { value: '3', p: 0.62 } }), 'low_p'],
    ['the two orders disagree', () => confident('3', { 'd1_next#a': { value: '3' }, 'd1_next#b': { value: '4' } }), 'orders_disagree'],
    ['none of these', () => confident('none'), 'none'],
    ['the companion is in the 0.3–0.7 band', () => confident('3', { d1_fits: { value: 'yes', p: 0.55 } }), 'fits_low'],
    ['a sign-in page (D3)', () => confident('3', { d3_page_type: { value: 'sign_in', p: 0.99 } }), 'page_type'],
    ['an option that maps to no routine action', () => confident('77'), 'not_routine'],
    ['a commit-class tool', () => confident('50'), 'commit_class'],
    ['an action that would open an intent', () => confident('51'), 'commit_class'],
    ['an uncalibrated model version', () => new FakeDecisionPort({ backend: 'openai', modelVersion: 'gpt-6-luna-2027-01-01', answers: { d1_next: { value: '3', p: 0.99 }, d1_fits: { value: 'yes' }, d3_page_type: { value: 'content' } } }), 'not_calibrated'],
  ];
  it.each(cases)('%s', async (_name, port, reason) => {
    const r = await oneRound(port());
    expect(r.fired).toEqual([]);
    expect(r.requests).toBe(2);
    const d1 = r.rows.find((x) => x.point === 'd1')!;
    expect(d1).toMatchObject({ acted: false, handBack: reason });
  });

  it('an uncertain live answer gives the LLM one line of ids and a number, never a label', async () => {
    const r = await oneRound(new FakeDecisionPort({ backend: 'openai', modelVersion: 'gpt-6-luna', answers: { d1_next: { value: '14', p: 0.62, dist: { '14': 0.62, '22': 0.3, scroll: 0.05, '9999': 0.9 } }, d1_fits: { value: 'yes' }, d3_page_type: { value: 'content' } } }), ['d1'], undefined);
    // 14 is not offered by this hook: the answer is read as no answer. Use an offered pair instead.
    expect(r.rows.find((x) => x.point === 'd1')!.handBack).toBe('no_answer');
    const s = await oneRound(new FakeDecisionPort({ backend: 'openai', modelVersion: 'gpt-6-luna', answers: { d1_next: { value: '4', p: 0.62, dist: { '4': 0.62, '7': 0.3, scroll: 0.05, '9999': 0.99 } }, d1_fits: { value: 'yes' }, d3_page_type: { value: 'content' } } }));
    expect(s.log).toContain('The decision model was unsure (p=0.62) between [4] and [7]: its confidence was below its threshold.');
    expect(s.log.join('\n')).not.toContain('Mark ');
    // In shadow the LLM reads nothing new.
    const shadow = await oneRound(new FakeDecisionPort({ backend: 'openai', modelVersion: 'gpt-6-luna', answers: { d1_next: { value: '4', p: 0.62 }, d1_fits: { value: 'yes' }, d3_page_type: { value: 'content' } } }), []);
    expect(shadow.log.join('\n')).not.toContain('decision model');
  });

  it('a port that throws, answers null or hangs is an LLM round, counted', async () => {
    for (const behaviour of [{ throw: 'boom' }, { null: true }] as const) {
      const fake = confident('3');
      fake.always = behaviour;
      const r = await oneRound(fake);
      expect(r.fired).toEqual([]);
      expect(r.requests).toBe(2);
      expect(r.ctx.memory.decision!.errors).toBe(1);
      expect(r.rows.find((x) => x.point === 'd1')).toMatchObject({ handBack: 'no_answer', answer: null, backend: 'unknown' });
    }
    const slow = confident('3');
    slow.always = { delayMs: 5_000 };
    const r = await oneRound(slow, ['d1'], undefined, { timeoutMs: 20, identity: { backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna' } });
    expect(r.fired).toEqual([]);
    expect(r.rows.find((x) => x.point === 'd1')).toMatchObject({ handBack: 'no_answer', backend: 'openai' });
  });

  it('a failed landing (D2) after a decision-model step hands back, and the next round is the LLM\'s', async () => {
    let n = 0;
    const fake = confident('3');
    const h = hook(() => {
      n += 1;
      fake.answer('d1_next', { value: String(n), p: 0.97 });
      if (n === 2) fake.answer('d2_landed', { value: 'no', p: 0.9 });
    });
    const { gate, rows } = gateOf(fake, ['d1']);
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate, h);
    await runLoop(s.ctx, s.profile as never);
    expect(fired).toEqual(['click 1']);
    expect(rows.filter((r) => r.point === 'd1').map((r) => r.handBack)).toEqual([null, 'not_landed']);
    expect(s.run.model.requests).toHaveLength(2);
  });
});

describe('eligibility', () => {
  const asked = (r: { rows: DecisionRecord[] }) => r.rows.length > 0;

  it('no plan item in progress: never asked', async () => {
    const fake = confident('3');
    const { gate } = gateOf(fake, ['d1']);
    const s = setup([[['click_mark', { n: 1, double: false, reason: 'x' }]], [DONE, FINISH]] as never, gate);
    await runLoop(s.ctx, s.profile as never);
    expect(fake.calls).toHaveLength(0);
    expect(lastDecisionIneligible(s.ctx)).toBe('no_plan_item');
  });

  it('each rule, in order', () => {
    const { gate } = gateOf(confident(), ['d1']);
    const s = setup([], gate);
    const ctx = s.ctx;
    expect(decisionIneligible(ctx, gate, false)).toBe('no_plan_item');
    ctx.memory.plan = { version: 1, items: [{ id: 'p1', text: 'Open bills', status: 'doing' }] };
    expect(decisionIneligible(ctx, gate, false)).toBeNull();
    ctx.tier = 'frontier';
    expect(decisionIneligible(ctx, gate, false)).toBe('escalated');
    ctx.tier = 'standard';
    ctx.memory.onCapableModel = true;
    expect(decisionIneligible(ctx, gate, false)).toBe('escalated');
    ctx.memory.onCapableModel = false;
    expect(decisionIneligible(ctx, { ...gate, baseline: true }, false)).toBe('baseline');
    ctx.memory.decision = { streak: 6, last: null, notLanded: false, stallPlanVersion: null, errors: 0 };
    expect(decisionIneligible(ctx, gate, false)).toBe('streak');
    ctx.memory.decision = { streak: 5, last: null, notLanded: true, stallPlanVersion: null, errors: 0 };
    expect(decisionIneligible(ctx, gate, false)).toBe('not_landed');
    ctx.memory.decision = { streak: 0, last: null, notLanded: false, stallPlanVersion: 1, errors: 0 };
    expect(decisionIneligible(ctx, gate, false)).toBe('stall');
    ctx.memory.plan = { ...ctx.memory.plan, version: 2 };
    expect(decisionIneligible(ctx, gate, false)).toBeNull();
    expect(decisionIneligible(ctx, gate, true)).toBe('llm_must_read');
    ctx.memory.unknownSteps = [{ seq: 3 } as never];
    expect(decisionIneligible(ctx, gate, false)).toBe('unknown_step');
    ctx.memory.unknownSteps = [];
    ctx.memory.pendingConfirmation = { prompt: 'Pay?', tries: 0 };
    expect(decisionIneligible(ctx, gate, false)).toBe('confirmation');
  });

  it('the kill switch is read every round: off, the next round goes to the LLM without asking', async () => {
    let n = 0;
    const fake = confident('3');
    const { gate, state } = gateOf(fake, ['d1']);
    const h = hook(() => {
      n += 1;
      fake.answer('d1_next', { value: String(n), p: 0.97 });
      // After the second decision-model step the administrator turns the decision model off.
      if (n === 2) state.on = false;
    });
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate, h);
    await runLoop(s.ctx, s.profile as never);
    expect(fired).toEqual(['click 1', 'click 2']);
    expect(fake.calls).toHaveLength(2);
    expect(state.reads).toBe(3);
    expect(lastDecisionIneligible(s.ctx)).toBe('kill_switch');
    expect(s.run.model.requests).toHaveLength(2);
  });

  it('a stall blocks the gate until the LLM next updates the plan', async () => {
    // The decision model clicks mark 3 over and over: the repeat detector fires, and the LLM gets the round.
    const fake = confident('3');
    const { gate, rows } = gateOf(fake, ['d1']);
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate);
    await runLoop(s.ctx, s.profile as never);
    expect(fired.length).toBeGreaterThan(1);
    expect(fired.length).toBeLessThan(DECISION_STREAK_MAX);
    expect(s.ctx.memory.decision!.stallPlanVersion).toBe(1);
    expect(lastDecisionIneligible(s.ctx)).toBe('stall');
    expect(rows.filter((r) => r.acted)).toHaveLength(fired.length);
  });

  it('a benchmark baseline is never asked', async () => {
    const r = await oneRound(confident('3'), ['d1'], undefined, { baseline: true });
    expect(asked(r)).toBe(false);
    expect(r.asked).toBe(0);
  });

  it("the owner's chat guidance arrives: that round is the LLM's", async () => {
    const s = await oneRound(confident('3'), ['d1'], (ctx) => {
      const store = ctx.ports.store as unknown as { takeGuidance: () => Promise<string[]> };
      let n = 0;
      store.takeGuidance = async () => (n++ === 1 ? ['Use the PDF link'] : []);
      (ctx.run as { conversationId: string | null }).conversationId = 'chat-1';
    });
    expect(s.fired).toEqual([]);
    expect(lastDecisionIneligible(s.ctx)).toBe('llm_must_read');
  });
});

describe('Stop and Pause', () => {
  it('Stop between decision-model steps: the next step is never asked or run', async () => {
    let n = 0;
    const fake = confident('3');
    const s0 = { ctl: null as null | { requested: boolean } };
    const h = hook(() => {
      n += 1;
      fake.answer('d1_next', { value: String(n), p: 0.97 });
    });
    const { gate } = gateOf(fake, ['d1']);
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate, h);
    s0.ctl = s.run.control;
    // The owner presses Stop as the first decision-model click runs.
    const original = clickMark.execute;
    (clickMark as { execute: typeof original }).execute = async (ctx, args, d) => {
      const out = await original(ctx, args, d);
      s0.ctl!.requested = true;
      return out;
    };
    try {
      expect(await runLoop(s.ctx, s.profile as never)).toBe('cancelled');
    } finally {
      (clickMark as { execute: typeof original }).execute = original;
    }
    expect(fired).toEqual(['click 1']);
    expect(fake.calls).toHaveLength(1);
  });

  it('Pause while asking: nothing is acted on or recorded', async () => {
    const fake = confident('3');
    const { gate, rows } = gateOf(fake, ['d1']);
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate);
    const ask = fake.ask.bind(fake);
    fake.ask = async (...a) => {
      s.run.control.pauseRequested = true;
      return ask(...a);
    };
    expect(await runLoop(s.ctx, s.profile as never)).toBe('paused');
    expect(fired).toEqual([]);
    expect(rows).toEqual([]);
  });
});

// ---- E62.11 (#1406): live next-step decisions (D1, D2): one log line per hand-back, naming its reason; each recorded ----

const dmLines = (log: string[]) => log.filter((l) => l.startsWith('The decision model'));

describe('E62.11: each hand-back gives the LLM exactly one line naming its reason, and is recorded', () => {
  const cases: [string, () => DecisionPort, string, RegExp][] = [
    ['low p', () => confident('3', { d1_next: { value: '3', p: 0.62, dist: { '3': 0.62, '4': 0.2 } } as never }), 'low_p', /^The decision model was unsure \(p=0\.62\) between \[3\] and \[4\]: its confidence was below its threshold\.$/],
    ['the two orders disagree', () => confident('3', { 'd1_next#a': { value: '3' }, 'd1_next#b': { value: '4' } }), 'orders_disagree', /: it chose differently when the options were reordered\.$/],
    ['the companion says it does not fit', () => confident('3', { d1_fits: { value: 'yes', p: 0.55 } }), 'fits_low', /: it was not sure its choice fits the current plan item\.$/],
    ['none fits', () => confident('none'), 'none', /^The decision model found no routine option that fits the current plan item\.$/],
    ['a commit-class tool', () => confident('50'), 'commit_class', /^The decision model left the next step to you: it submits a form or commits/],
    ['an action that would open an intent', () => confident('51'), 'commit_class', /^The decision model left the next step to you: it submits a form or commits/],
  ];
  it.each(cases)('%s', async (_name, port, reason, line) => {
    const r = await oneRound(port());
    expect(r.fired).toEqual([]);
    expect(r.requests).toBe(2);
    expect(r.rows.find((x) => x.point === 'd1')).toMatchObject({ acted: false, handBack: reason, live: true });
    expect(dmLines(r.log)).toHaveLength(1);
    expect(dmLines(r.log)[0]).toMatch(line);
    // Ids and numbers only: never an option's label.
    expect(r.log.join('\n')).not.toContain('Mark ');
  });

  it('in shadow, none of them tells the LLM anything', async () => {
    for (const [, port] of cases) expect(dmLines((await oneRound(port(), [])).log)).toEqual([]);
  });

  it('every reason has its own line', () => {
    const lines = (['low_p', 'orders_disagree', 'fits_low', 'none', 'commit_class', 'not_landed', 'stall'] as const).map((r) => handBackLine(r, { p: 0.5, options: ['[1]', '[2]'], mark: 4 }));
    expect(new Set(lines).size).toBe(7);
    expect(handBackLine('not_landed', { mark: 4 })).toBe("The decision model's last step ([4]) did not seem to land: look at the page and decide the next step.");
    expect(handBackLine('stall', { mark: 4 })).toBe("The decision model's steps ([4]) made no progress on the page: it waits until you next update the plan.");
  });

  it('did not land: one line naming the step, a not_landed row, and no decision-model step until the LLM acts', async () => {
    let n = 0;
    const fake = confident('3');
    const h = hook(() => {
      n += 1;
      fake.answer('d1_next', { value: String(n), p: 0.97 });
      fake.answer('d2_landed', { value: n === 2 ? 'no' : 'yes', p: 0.9 });
    });
    const { gate, rows } = gateOf(fake, ['d1', 'd2']);
    // Round 3 (after "no"): the LLM only updates its plan (no action). Round 4: not asked (still not landed). The LLM then clicks; round 5
    // is the decision model's again.
    const NOTE = ['plan', { items: null, update: [{ id: 'p1', status: 'doing', note: 'Looking again' }] }] as const;
    const s = setup([[PLAN], [NOTE], [['click_mark', { n: 8, double: false, reason: 'x' }]], [DONE, FINISH]] as never, gate, h);
    let after = 0;
    // The kill switch is read on rounds 2, 3 and 5 (round 4 is not eligible, so it is not read); off on round 6: the LLM finishes.
    gate.enabled = async () => ++after <= 3;
    await runLoop(s.ctx, s.profile as never);
    expect(fired).toEqual(['click 1', 'click 8', 'click 3']);
    expect(rows.filter((r) => r.point === 'd2').map((r) => r.answer)).toEqual(['no', 'yes']);
    expect(rows.filter((r) => r.point === 'd1').map((r) => [r.round, r.handBack, r.acted])).toEqual([
      [2, null, true],
      [3, 'not_landed', false],
      [5, null, true],
    ]);
    expect(dmLines(s.ctx.memory.log)).toEqual(["The decision model's last step ([1]) did not seem to land: look at the page and decide the next step."]);
  });

  it('a stall on the decision model\'s own steps: one line, one stall row, and no step until the plan is updated', async () => {
    const fake = confident('3');
    const { gate, rows } = gateOf(fake, ['d1']);
    const s = setup([[PLAN], [DONE, FINISH]] as never, gate);
    await runLoop(s.ctx, s.profile as never);
    expect(lastDecisionIneligible(s.ctx)).toBe('stall');
    const stall = rows.filter((r) => r.handBack === 'stall');
    expect(stall).toEqual([expect.objectContaining({ point: 'd1', answer: null, p: null, acted: false, live: true, tool: null, latencyMs: 0 })]);
    expect(dmLines(s.ctx.memory.log)).toEqual(["The decision model's steps ([3]) made no progress on the page: it waits until you next update the plan."]);
  });

  it('a stall on the LLM\'s own steps is not a decision-model hand-back', async () => {
    const fake = confident('none');
    const { gate, rows } = gateOf(fake, ['d1']);
    const click = ['click_mark', { n: 1, double: false, reason: 'x' }] as const;
    const s = setup([[PLAN, click], [click], [click], [click], [click], [DONE, FINISH]] as never, gate);
    await runLoop(s.ctx, s.profile as never);
    expect(rows.filter((r) => r.handBack === 'stall')).toEqual([]);
    expect(dmLines(s.ctx.memory.log).every((l) => !l.includes('no progress'))).toBe(true);
  });
});

describe('E62.11: the page is read once more before a live click', () => {
  function withCheck(check: () => Promise<boolean>) {
    const base = hook();
    const calls = { n: 0 };
    return {
      calls,
      h: {
        ...base,
        action: (c: Ctx, id: string) => {
          const a = base.action(c, id);
          return a && a.kind === 'click' && a.name === 'click_mark'
            ? {
                ...a,
                stillRoutine: async () => {
                  calls.n += 1;
                  return check();
                },
              }
            : a;
        },
      } as DecisionProfile<Ctx>,
    };
  }

  it('a target that submits a form or commits hands back as commit_class: nothing is sent, one line', async () => {
    for (const check of [async () => false, async () => Promise.reject(new Error('page gone'))]) {
      const { h, calls } = withCheck(check);
      const { gate, rows } = gateOf(confident('3'), ['d1']);
      const s = setup([[PLAN], [DONE, FINISH]] as never, gate, h);
      let once = true;
      gate.enabled = async () => {
        const on = once;
        once = false;
        return on;
      };
      await runLoop(s.ctx, s.profile as never);
      expect(fired).toEqual([]);
      expect(calls.n).toBe(1);
      expect(rows.find((r) => r.point === 'd1')).toMatchObject({ acted: false, handBack: 'commit_class', tool: 'click_mark' });
      expect(dmLines(s.ctx.memory.log)).toEqual(['The decision model left the next step ([3]) to you: it submits a form or commits, which the decision model never does.']);
    }
  });

  it('a routine target is clicked; in shadow the page is never read for it', async () => {
    const live = withCheck(async () => true);
    const a = gateOf(confident('3'), ['d1']);
    let once = true;
    a.gate.enabled = async () => {
      const on = once;
      once = false;
      return on;
    };
    const s = setup([[PLAN], [DONE, FINISH]] as never, a.gate, live.h);
    await runLoop(s.ctx, s.profile as never);
    expect(fired).toEqual(['click 3']);
    expect(live.calls.n).toBe(1);
    const shadow = withCheck(async () => true);
    const b = gateOf(confident('3'), []);
    const t = setup([[PLAN], [DONE, FINISH]] as never, b.gate, shadow.h);
    await runLoop(t.ctx, t.profile as never);
    expect(shadow.calls.n).toBe(0);
  });
});
