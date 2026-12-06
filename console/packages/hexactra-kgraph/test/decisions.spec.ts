// E62.10 (#1405): D5, the decision model in a replay, with the fake decision port.
// - Without a decision port (every run whose agent mode is not decision_model) the judge is the host's own, unchanged, and nothing is asked.
// - The `judge` step asks the decision model instead of the fast-tier judge when the point is live and calibrated; in shadow, or unsure,
//   the fast-tier judge answers as before and the answer is recorded.
// - Re-find: a Choice over the top-K numbered controls (two shuffled orders) and the companion yes/no; only an offered number is used.
// - A mismatch is classified: another page hands over at once (no rung, no model call); an interrupt tries rung 2 first.
// - A decision-model failure is never a replay failure.
import { type DecisionGatePort, type DecisionPoint, type DecisionRecord, type HarnessMemory, type RunContext } from '@marinoscar/hexactra-agent';
import { fakeRun, FakeDecisionPort, TEST_DECISION_THRESHOLDS } from '@marinoscar/hexactra-agent/testing';

import { executeProcedure, RecoveryLadder, withDecisionModel, type RecoveryStrategy, type Rung } from '../src/execute';
import { harnessDecisions, REFIND_MAX_CONTROLS, topControls } from '../src/harness';
import type { JudgePort, LocateRequest } from '../src/ports';
import { aVersion, call, fakePorts, FakeJudge, lit, out } from '../src/testing';

type Ctx = RunContext<HarnessMemory, Record<string, never>>;

const fast = () => new FakeJudge(() => ({ ok: true, value: { paid: false, status: 'due' } }));

function runWith(answers: Record<string, { value: string; p?: number }>, live: DecisionPoint[] = ['judge'], over: Partial<DecisionGatePort> = {}) {
  const port = new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 80, answers });
  const rows: DecisionRecord[] = [];
  const gate: DecisionGatePort = { port, live, enabled: async () => true, record: (r) => void rows.push(...r), thresholds: TEST_DECISION_THRESHOLDS, ...over };
  const run = fakeRun({ ports: { decision: gate } });
  return { ctx: run.ctx as Ctx, port, rows, run };
}

const JUDGE_STEP = { id: 'j1', kind: 'judge', label: 'is it paid', inputs: { bill: out('c1') }, output: [{ name: 'paid', type: 'boolean' }, { name: 'status', type: 'enum', values: ['due', 'paid', 'late'] }] } as never;
const version = () => aVersion([call('c1', 'read_bill', { id: lit('b1') }), JUDGE_STEP]);

describe('withDecisionModel', () => {
  it('without a decision port the host judge is returned as it is (the replay is byte-identical)', () => {
    const judge = fast();
    expect(withDecisionModel(judge, null)).toBe(judge);
    expect(withDecisionModel(judge, undefined)).toBe(judge);
  });

  it('the decision model answers first; null, or a throw, falls back to the host judge', async () => {
    const judge = fast();
    const answered = withDecisionModel(judge, { judge: async () => ({ ok: true, value: { paid: true } }), locate: async () => ({ mark: 4 }), classify: async () => null });
    expect(await answered.judge({ goal: 'g', inputs: {}, output: [] })).toEqual({ ok: true, value: { paid: true } });
    expect(await answered.locate!({ tool: 'click', role: null, label: null, anchor: null, elements: [] })).toEqual({ mark: 4 });
    expect(judge.requests).toHaveLength(0);
    const silent = withDecisionModel(judge, {
      judge: async () => null,
      locate: async () => {
        throw new Error('boom');
      },
      classify: async () => null,
    });
    expect(await silent.judge({ goal: 'g', inputs: {}, output: [] })).toEqual({ ok: true, value: { paid: false, status: 'due' } });
    expect(await silent.locate!({ tool: 'click', role: null, label: null, anchor: null, elements: [] })).toEqual({ mark: null });
    expect(judge.requests).toHaveLength(1);
  });
});

describe('harnessDecisions: the judge step (D5)', () => {
  it('no decision port (a Standard run): null, nothing asked', () => {
    expect(harnessDecisions(fakeRun().ctx as never)).toBeNull();
  });

  it('live and calibrated: the decision model answers the judge step and the fast-tier judge is not called', async () => {
    const { ctx, port, rows } = runWith({ kg_judge_0: { value: 'yes', p: 0.97 }, kg_judge_1: { value: 'v2', p: 0.96 } });
    const judge = fast();
    const ports = { ...fakePorts(), judge: withDecisionModel(judge, harnessDecisions(ctx)) };
    ports.tools.on('read_bill', { ok: true, text: 'Bill b1: paid late', digest: 'd1' });
    const r = await executeProcedure(version(), {}, ports, { goal: 'Check whether my bill is paid' });
    expect(r.status).toBe('completed');
    expect(r.results.j1!.value).toEqual({ paid: true, status: 'late' });
    expect(judge.requests).toHaveLength(0);
    // One call: the yes/no and the list twice, in two orders; the field names and values are data in the state, never a prompt.
    expect(port.calls).toHaveLength(1);
    const [c] = port.calls;
    expect(c!.questions.map((q) => q.id)).toEqual(['kg_judge_0', 'kg_judge_1#a', 'kg_judge_1#b']);
    for (const q of c!.questions) {
      expect(q.prompt).not.toMatch(/paid|status|late/);
      if (q.kind === 'choice') expect(q.options.map((o) => o.id).sort()).toEqual(['v0', 'v1', 'v2']);
    }
    expect(c!.state).toContain('"status"');
    expect(rows.map((x) => [x.point, x.answer, x.acted, x.live, x.handBack])).toEqual([
      ['judge', 'yes', true, true, null],
      ['judge', 'v2', true, true, null],
    ]);
  });

  it('shadow (not live), not calibrated, or unsure: recorded, and the fast-tier judge answers as before', async () => {
    const cases: [Record<string, { value: string; p?: number }>, DecisionPoint[], Partial<DecisionGatePort>, string][] = [
      [{ kg_judge_0: { value: 'yes', p: 0.97 }, kg_judge_1: { value: 'v2', p: 0.97 } }, [], {}, 'shadow'],
      [{ kg_judge_0: { value: 'yes', p: 0.97 }, kg_judge_1: { value: 'v2', p: 0.97 } }, ['judge'], { thresholds: undefined }, 'not_calibrated'],
      [{ kg_judge_0: { value: 'yes', p: 0.6 }, kg_judge_1: { value: 'v2', p: 0.97 } }, ['judge'], {}, 'low_p'],
      [{ kg_judge_0: { value: 'yes', p: 0.97 }, 'kg_judge_1#a': { value: 'v2', p: 0.97 }, 'kg_judge_1#b': { value: 'v0', p: 0.97 } }, ['judge'], {}, 'orders_disagree'],
    ];
    for (const [answers, live, over, reason] of cases) {
      const { ctx, rows } = runWith(answers, live, over);
      const judge = fast();
      const ports = { ...fakePorts(), judge: withDecisionModel(judge, harnessDecisions(ctx)) };
      ports.tools.on('read_bill', { ok: true, text: 'Bill b1', digest: 'd1' });
      const r = await executeProcedure(version(), {}, ports, { goal: 'Check the bill' });
      expect(r.status).toBe('completed');
      expect(r.results.j1!.value).toEqual({ paid: false, status: 'due' });
      expect(judge.requests).toHaveLength(1);
      expect(rows.every((x) => !x.acted)).toBe(true);
      expect(rows.map((x) => x.handBack)).toContain(reason);
    }
  });

  it('a step with a free-text field is the fast tier\'s: nothing is asked', async () => {
    const { ctx, port } = runWith({});
    const dm = harnessDecisions(ctx)!;
    expect(await dm.judge({ goal: 'g', inputs: {}, output: [{ name: 'summary', type: 'string' }] })).toBeNull();
    expect(await dm.judge({ goal: 'g', inputs: {}, output: [{ name: 'n', type: 'number' }] })).toBeNull();
    expect(port.calls).toHaveLength(0);
  });

  it('a port that throws, or the kill switch off: null, and the walk goes on with the fast-tier judge', async () => {
    for (const over of [{ enabled: async () => false }, {}]) {
      const { ctx, port } = runWith({}, ['judge'], over);
      if (!('enabled' in over)) port.always = { throw: 'down' };
      const judge = fast();
      const ports = { ...fakePorts(), judge: withDecisionModel(judge, harnessDecisions(ctx)) };
      ports.tools.on('read_bill', { ok: true, text: 'Bill b1', digest: 'd1' });
      expect((await executeProcedure(version(), {}, ports, { goal: 'g' })).status).toBe('completed');
      expect(judge.requests).toHaveLength(1);
    }
  });
});

const page = (n: number): LocateRequest['elements'][number][] => Array.from({ length: n }, (_, i) => ({ n: i + 1, role: i === 30 ? 'button' : 'link', name: i === 30 ? 'Download bill' : `Link ${i + 1}`, tag: 'a' }));
const REQ: LocateRequest = { tool: 'click', role: 'button', label: 'Download bill', anchor: null, elements: page(40) };

describe('harnessDecisions: re-find (D5)', () => {
  it('a Choice over the top-K controls and the companion yes/no; a live, agreeing answer is the mark', async () => {
    const { ctx, port, rows } = runWith({ kg_refind: { value: '31', p: 0.95 }, kg_refind_fits: { value: 'yes', p: 0.9 } });
    expect(await harnessDecisions(ctx)!.locate(REQ)).toEqual({ mark: 31 });
    const qs = port.calls[0]!.questions;
    expect(qs.map((q) => q.id)).toEqual(['kg_refind#a', 'kg_refind#b', 'kg_refind_fits']);
    const offered = (qs[0] as { options: { id: string }[] }).options.map((o) => o.id);
    expect(offered).toHaveLength(REFIND_MAX_CONTROLS);
    expect(offered).toContain('31');
    expect(rows.map((r) => [r.point, r.answer, r.acted])).toEqual([
      ['refind', '31', true],
      ['rf_fits', 'yes', false],
    ]);
  });

  it('"not on the page", confidently: no mark, and the model rung is not needed', async () => {
    const { ctx } = runWith({ kg_refind: { value: 'none', p: 0.95 }, kg_refind_fits: { value: 'no', p: 0.96 } });
    const host: JudgePort = { judge: async () => ({ ok: false }), locate: jest.fn(async () => ({ mark: 7 })) };
    expect(await withDecisionModel(host, harnessDecisions(ctx)).locate!(REQ)).toEqual({ mark: null });
    expect(host.locate).not.toHaveBeenCalled();
  });

  it('an answer outside the offered set, a weak companion or shadow: the host\'s model rung answers', async () => {
    for (const [answers, live] of [
      [{ kg_refind: { value: '999', p: 0.99 }, kg_refind_fits: { value: 'yes', p: 0.9 } }, ['judge']],
      [{ kg_refind: { value: '31', p: 0.99 }, kg_refind_fits: { value: 'yes', p: 0.5 } }, ['judge']],
      [{ kg_refind: { value: '31', p: 0.99 }, kg_refind_fits: { value: 'yes', p: 0.9 } }, []],
    ] as const) {
      const { ctx } = runWith(answers as never, [...live]);
      const host: JudgePort = { judge: async () => ({ ok: false }), locate: jest.fn(async () => ({ mark: 7 })) };
      expect(await withDecisionModel(host, harnessDecisions(ctx)).locate!(REQ)).toEqual({ mark: 7 });
      expect(host.locate).toHaveBeenCalledTimes(1);
    }
  });

  it('top-K keeps the controls closest to the step, in page order', () => {
    const kept = topControls(REQ);
    expect(kept).toHaveLength(REFIND_MAX_CONTROLS);
    expect(kept[0]!.n).toBeLessThan(kept[1]!.n);
    expect(kept.map((e) => e.n)).toContain(31);
    expect(topControls({ ...REQ, elements: page(5) })).toHaveLength(5);
  });
});

describe('a mismatch is classified (D5)', () => {
  const strat = (rung: Rung, seen: string[], outcome: 'recovered' | 'no' = 'no'): RecoveryStrategy => ({ rung, attempt: async (f) => (seen.push(`${rung}:${f.classified ?? '-'}`), outcome) });
  const step = aVersion([call('s1', 'click', {})]).steps[0]!;
  const all = (seen: string[]) => [strat('wait', seen), strat('interrupts', seen, 'recovered'), strat('reresolve', seen), strat('locate', seen)];

  it('another page hands over at once: no rung, no model call', async () => {
    const seen: string[] = [];
    const ladder = new RecoveryLadder(all(seen), undefined, { classify: async () => 'different_page' });
    expect(await ladder.recover({ step, kind: 'precondition' })).toEqual({ recovered: false });
    expect(seen).toEqual([]);
    expect(ladder.classified).toEqual([{ step: 's1', kind: 'different_page' }]);
  });

  it('an interrupt is closed first (rung 2 before the wait)', async () => {
    const seen: string[] = [];
    const ladder = new RecoveryLadder(all(seen), undefined, { classify: async () => 'interrupt' });
    expect(await ladder.recover({ step, kind: 'precondition' })).toEqual({ recovered: true, rung: 'interrupts' });
    expect(seen).toEqual(['interrupts:interrupt']);
  });

  it('no answer, the same page, or a throwing classify: the ladder in its order (as without the decision model)', async () => {
    for (const classify of [async () => null, async () => 'same_page' as const, async () => Promise.reject(new Error('x'))]) {
      const seen: string[] = [];
      const ladder = new RecoveryLadder(all(seen), undefined, { classify });
      expect(await ladder.recover({ step, kind: 'precondition' })).toEqual({ recovered: true, rung: 'interrupts' });
      expect(seen.map((s) => s.split(':')[0])).toEqual(['wait', 'interrupts']);
    }
  });

  it('harnessDecisions.classify: a live, agreeing answer is the kind; otherwise null', async () => {
    const live = runWith({ kg_mismatch: { value: 'different_page', p: 0.95 } });
    const req = { tool: 'click', role: 'button', label: 'Pay', expected: { host: 'a.example' }, observed: { host: 'b.example' }, elements: page(3) };
    expect(await harnessDecisions(live.ctx)!.classify(req)).toBe('different_page');
    expect(live.rows).toEqual([expect.objectContaining({ point: 'mismatch', answer: 'different_page', acted: true, agree: true })]);
    const opts = (live.port.calls[0]!.questions[0] as { options: { id: string }[] }).options.map((o) => o.id).sort();
    expect(opts).toEqual(['different_page', 'interrupt', 'same_page']);
    const shadow = runWith({ kg_mismatch: { value: 'interrupt', p: 0.95 } }, []);
    expect(await harnessDecisions(shadow.ctx)!.classify(req)).toBeNull();
    expect(shadow.rows[0]).toMatchObject({ acted: false, handBack: 'shadow' });
  });
});
