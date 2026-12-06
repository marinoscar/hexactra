// E62.10 (#1405): the first decision points that act, with the fake decision port.
// - A point acts only on a row calibrated (not provisional) for it: the production table's provisional row keeps a live point in shadow.
// - D3 routes a page type to an existing behaviour: a `start` action (the learned sign-in routine) starts it and the LLM is not called
//   for that round; one that does not apply hands back; in shadow it is never started.
// - `askDecisionPoint` (D5, outside the loop's gate): nothing without the port or with the kill switch off; live only when listed AND
//   calibrated; `recordDecisionPoint` fills the round, the next step's seq and the backend.
import { z } from 'zod';

import { defineRunnerTool, planTool, type DecisionProfile, type DecisionRoundQuestions, type HarnessMemory, type LoopProfile, type RunContext } from '../src';
import { askDecisionPoint, decisionPointsBound, recordDecisionPoint, runLoop } from '../src/engine';
import { DECISION_THRESHOLDS, decisionThresholdsFor, isPointCalibrated, pointThreshold } from '../src/decision-thresholds';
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
const PLAN = ['plan', { items: [{ id: null, text: 'Open the bills page', status: 'doing' }], update: null }] as const;
const DONE = ['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }] }] as const;
const FINISH = ['finish', { success: true, result: 'Done.' }] as const;

/** A toolset whose D3 routes `banner` to its close mark (9) and `sign_in` to a start action; `started` says whether the routine applies. */
function hook(applies: boolean, starts: string[]): DecisionProfile<Ctx> {
  return {
    round: (): DecisionRoundQuestions => ({
      state: 'STATE',
      next: { id: 'd1_next', kind: 'choice', prompt: 'Which?', options: [1, 2, 9].map((n) => ({ id: String(n), label: `Mark ${n}` })), allowNone: true },
      fits: { id: 'd1_fits', kind: 'yesno', prompt: 'Fits?' },
      landed: null,
      pageType: { id: 'd3_page_type', kind: 'choice', prompt: 'Type?', options: ['content', 'sign_in', 'banner', 'captcha'].map((id) => ({ id, label: id })) },
      contentType: 'content',
      pageRoutes: { banner: 'close_banner', sign_in: 'sign_in_routine' },
    }),
    action: (_ctx, id) => {
      if (id === 'close_banner') return { kind: 'click', name: 'click_mark', args: { n: 9, double: false, reason: 'close' }, mark: 9 };
      if (id === 'sign_in_routine')
        return {
          kind: 'start',
          name: 'sign_in_routine',
          args: null,
          start: async () => {
            starts.push('sign_in');
            return applies;
          },
        };
      return /^\d+$/.test(id) ? { kind: 'click', name: 'click_mark', args: { n: Number(id), double: false, reason: 'r' }, mark: Number(id) } : null;
    },
  };
}

const port = (page: string, p = 0.97): FakeDecisionPort =>
  new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 90, answers: { d1_next: { value: '1', p: 0.97 }, d1_fits: { value: 'yes', p: 0.95 }, d3_page_type: { value: page, p } } });

function gateOf(p: DecisionPort, live: DecisionPoint[], thresholds: DecisionGatePort['thresholds'] = TEST_DECISION_THRESHOLDS) {
  const rows: DecisionRecord[] = [];
  let reads = 0;
  // Only the first round the gate reaches is on: then the LLM finishes.
  const gate: DecisionGatePort = { port: p, live, enabled: async () => reads++ === 0, record: (r) => void rows.push(...r), thresholds };
  return { gate, rows };
}

async function run(gate: DecisionGatePort, h: DecisionProfile<Ctx>) {
  fired.length = 0;
  const r = fakeRun({ model: new ScriptedModel([[PLAN], [DONE, FINISH]] as never), ports: { decision: gate } });
  const profile: LoopProfile<Ctx> = { ...textProfile<Ctx>([clickMark as never, planTool as never, finish as never]), decision: h };
  const outcome = await runLoop(r.ctx as Ctx, profile as never);
  return { outcome, requests: r.model.requests.length, ctx: r.ctx as Ctx };
}

describe('the calibrated table (E62.10)', () => {
  it('the production rows are provisional: no point is calibrated, so nothing acts live until E62.7 measures them', () => {
    for (const [key, row] of Object.entries(DECISION_THRESHOLDS)) {
      expect(row.provisional).toBe(true);
      for (const p of ['d1', 'd2', 'd3', 'judge'] as const) expect([key, p, isPointCalibrated(row, p)]).toEqual([key, p, false]);
    }
    expect(pointThreshold(decisionThresholdsFor('openai', 'gpt-6-luna'), 'judge')).toBe(0.91);
  });

  it('a row lists its provisional points; a point without a τ is never calibrated', () => {
    const row = { d1: 0.9, d3: 0.9, provisional: ['d1'] as const, source: 't' };
    expect(isPointCalibrated(row, 'd3')).toBe(true);
    expect(isPointCalibrated(row, 'd1')).toBe(false);
    expect(isPointCalibrated(row, 'judge')).toBe(false);
    expect(isPointCalibrated(null, 'd3')).toBe(false);
    expect(isPointCalibrated(TEST_DECISION_THRESHOLDS('openai', 'gpt-6-luna'), 'judge')).toBe(true);
  });

  it('a live point on a provisional row stays in shadow (not_calibrated)', async () => {
    const { gate, rows } = gateOf(port('banner'), ['d3'], decisionThresholdsFor);
    const r = await run(gate, hook(true, []));
    expect(fired).toEqual([]);
    expect(r.requests).toBe(2);
    expect(rows.find((x) => x.point === 'd3')).toMatchObject({ acted: false, handBack: 'not_calibrated', live: true });
  });
});

describe('D3 routes a page type to an existing behaviour', () => {
  it('banner: its own close control, by a real click through executeTool; the LLM is not called for that round', async () => {
    const { gate, rows } = gateOf(port('banner'), ['d3']);
    const r = await run(gate, hook(true, []));
    expect(r.outcome).toBe('succeeded');
    expect(fired).toEqual(['click 9']);
    // The plan round and the finishing round: the banner round was the decision model's.
    expect(r.requests).toBe(2);
    expect(rows.find((x) => x.point === 'd3')).toMatchObject({ answer: 'banner', acted: true, live: true, tool: 'click_mark', handBack: null });
    expect(rows.find((x) => x.point === 'd1')).toMatchObject({ acted: false });
  });

  it('sign_in: starts the learned routine when it applies; the LLM is not called for that round', async () => {
    const starts: string[] = [];
    const { gate, rows } = gateOf(port('sign_in'), ['d3']);
    const r = await run(gate, hook(true, starts));
    expect(starts).toEqual(['sign_in']);
    expect(fired).toEqual([]);
    expect(r.requests).toBe(2);
    expect(rows.find((x) => x.point === 'd3')).toMatchObject({ answer: 'sign_in', acted: true, tool: 'sign_in_routine', handBack: null });
    // No D2 about a routine the host runs: the gate forgets the last action.
    expect(r.ctx.memory.decision?.last ?? null).toBeNull();
  });

  it('sign_in where no routine applies (the Knowledge Graph off, no routine for the site): the round is the LLM\'s', async () => {
    const starts: string[] = [];
    const { gate, rows } = gateOf(port('sign_in'), ['d3']);
    const r = await run(gate, hook(false, starts));
    expect(starts).toEqual(['sign_in']);
    expect(r.requests).toBe(2);
    expect(rows.find((x) => x.point === 'd3')).toMatchObject({ acted: false, handBack: 'not_routine' });
  });

  it('in shadow nothing is started or clicked', async () => {
    const starts: string[] = [];
    for (const page of ['sign_in', 'banner']) {
      const { gate, rows } = gateOf(port(page), []);
      const r = await run(gate, hook(true, starts));
      expect(r.requests).toBe(2);
      expect(rows.find((x) => x.point === 'd3')).toMatchObject({ acted: false, handBack: 'shadow' });
    }
    expect(starts).toEqual([]);
    expect(fired).toEqual([]);
  });

  it('captcha and error are always the LLM\'s; a low p is the LLM\'s', async () => {
    for (const [page, p] of [
      ['captcha', 0.99],
      ['banner', 0.5],
    ] as const) {
      const { gate, rows } = gateOf(port(page, p), ['d3']);
      const r = await run(gate, hook(true, []));
      expect(fired).toEqual([]);
      expect(r.requests).toBe(2);
      expect(rows.find((x) => x.point === 'd3')).toMatchObject({ acted: false, handBack: 'page_type' });
    }
  });
});

describe('askDecisionPoint (D5, outside the gate)', () => {
  const q = [{ id: 'kg_judge', kind: 'yesno' as const, prompt: 'Is it?' }];
  const yes = () => new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 50, answers: { kg_judge: { value: 'yes', p: 0.96 } } });

  it('without the port (every Standard run) nothing is asked', async () => {
    const r = fakeRun();
    expect(decisionPointsBound(r.ctx)).toBe(false);
    expect(await askDecisionPoint(r.ctx, 'judge', 'S', q)).toBeNull();
  });

  it('the kill switch off: nothing is asked', async () => {
    const p = yes();
    const r = fakeRun({ ports: { decision: { port: p, live: ['judge'], enabled: async () => false, record: () => undefined, thresholds: TEST_DECISION_THRESHOLDS } } });
    expect(await askDecisionPoint(r.ctx, 'judge', 'S', q)).toBeNull();
    expect(p.calls).toHaveLength(0);
  });

  it('live only when listed and calibrated; the rows carry the round, the next seq and the backend', async () => {
    const rows: DecisionRecord[] = [];
    const mk = (live: DecisionPoint[], thresholds?: DecisionGatePort['thresholds']) => fakeRun({ ports: { decision: { port: yes(), live, enabled: async () => true, record: (r) => void rows.push(...r), ...(thresholds ? { thresholds } : {}) } } });
    const live = await askDecisionPoint(mk(['judge'], TEST_DECISION_THRESHOLDS).ctx, 'judge', 'S', q);
    expect(live).toMatchObject({ live: true, tau: 0.91, latencyMs: 50 });
    expect((await askDecisionPoint(mk([], TEST_DECISION_THRESHOLDS).ctx, 'judge', 'S', q))!.live).toBe(false);
    expect((await askDecisionPoint(mk(['judge']).ctx, 'judge', 'S', q))!.live).toBe(false);
    const r = mk(['judge'], TEST_DECISION_THRESHOLDS);
    r.ctx.memory.chunks = 4;
    await recordDecisionPoint(r.ctx, live!, [{ point: 'judge', answer: 'yes', p: 0.96, acted: true, handBack: 'shadow', tool: null }]);
    expect(rows).toEqual([{ round: 4, seq: r.ctx.state.seq + 1, point: 'judge', backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', answer: 'yes', p: 0.96, agree: null, acted: true, handBack: null, tool: null, latencyMs: 50, live: true }]);
  });

  it('a port that throws is null, never an error', async () => {
    const p = yes();
    p.always = { throw: 'boom' };
    const r = fakeRun({ ports: { decision: { port: p, live: ['judge'], enabled: async () => true, record: () => undefined, thresholds: TEST_DECISION_THRESHOLDS } } });
    const a = await askDecisionPoint(r.ctx, 'judge', 'S', q);
    expect(a?.result ?? null).toBeNull();
  });
});
