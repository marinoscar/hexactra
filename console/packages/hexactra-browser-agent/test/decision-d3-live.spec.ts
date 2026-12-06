// E62.10 (#1405): D3 live in the browser, in the real loop over the fake browser. A page type starts the behaviour that already exists:
// - banner: a real click (`click_mark`) on the banner's own close control, the one routine mark whose whole label is a close word;
//   none, or several, and the round is the LLM's;
// - sign_in: the host's sign-in routine hook (bound only when the run uses the Knowledge Graph); absent or not applying: the LLM's;
// - loading: the wait; captcha and error: the LLM's. Shadow (d3 not live): nothing is clicked or started.
import { planTool, ToolRegistry, GatePipeline, defineRunnerTool, type DecisionGatePort, type DecisionPoint, type DecisionRecord, type LoopProfile } from '@marinoscar/hexactra-agent';
import { runLoop } from '@marinoscar/hexactra-agent/engine';
import { FakeDecisionPort, ScriptedModel, TEST_DECISION_THRESHOLDS } from '@marinoscar/hexactra-agent/testing';
import { z } from 'zod';

import type { BrowserContext } from '../src/context';
import { bannerCloseMark, browserDecisionProfile, D3_CLOSE_BANNER, D3_SIGN_IN_ROUTINE, DECISION_BANNER_REASON, parseDecisionMarks } from '../src/decision';
import { assembleRoundInput, observeRound, VISION_NOTES } from '../src/round';
import { fakeBrowserRun } from '../src/testing';
import { clickMark } from '../src/tools/click';
import { scroll } from '../src/tools/pointer';
import type { ScreenMark } from '../src/vision';

const mk = (n: number, role: string, text: string, over: Partial<ScreenMark> = {}): ScreenMark => ({ n, selector: `#m${n}`, role, text, x: 100 + 10 * n, y: 200, w: 40, h: 10, ...over });
const BANNER: ScreenMark[] = [mk(1, 'link', 'Billing'), mk(2, 'dialog', 'Get our app'), mk(3, 'button', 'Close'), mk(4, 'button', 'Reject all')];

const finish = defineRunnerTool({
  name: 'finish',
  group: 'control',
  description: 'End the run.',
  parameters: z.object({ success: z.boolean(), result: z.string() }),
  execute: async (ctx: BrowserContext, { success, result }) => {
    ctx.state.finished = { success, result };
    ctx.state.stop = 'finish';
    await ctx.record('finish', null, null, success, result, Date.now());
    return 'Finished.';
  },
});
const PLAN = ['plan', { items: [{ id: null, text: 'Open the billing page', status: 'doing' }], update: null }];
const DONE = [['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }] }], ['finish', { success: true, result: 'Done.' }]];

function setup(page: string, marks: ScreenMark[], live: DecisionPoint[] = ['d3']) {
  const run = fakeBrowserRun({ model: new ScriptedModel([[PLAN] as never, DONE as never]) });
  run.browser.url = 'https://bills.example.test/account';
  run.browser.marks = marks;
  const fake = new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', answers: { d1_next: { value: '1', p: 0.97 }, d1_fits: { value: 'yes', p: 0.95 }, d3_page_type: { value: page, p: 0.97 } } });
  const rows: DecisionRecord[] = [];
  let rounds = 0;
  const gate: DecisionGatePort = { port: fake, live, enabled: async () => rounds++ === 0, record: (r) => void rows.push(...r), thresholds: TEST_DECISION_THRESHOLDS };
  (run.ctx.ports as { decision?: DecisionGatePort }).decision = gate;
  const profile: LoopProfile<BrowserContext> = {
    instructions: 'Test agent.',
    registry: new ToolRegistry<BrowserContext>().registerAll([clickMark as never, scroll as never, planTool as never, finish as never]),
    pipeline: new GatePipeline<BrowserContext>(run.gates as never),
    visionNotes: VISION_NOTES,
    observe: (c) => observeRound(c),
    assembleInput: assembleRoundInput,
    contextLines: () => [],
    summarizeGuidance: (n) => n,
    aboutOwner: '',
    decision: browserDecisionProfile,
  };
  return { run, rows, profile };
}

const clicks = (run: ReturnType<typeof fakeBrowserRun>) => run.browser.actions.filter((a) => a.type === 'click_at' || a.type === 'click');

describe('D3 live in the browser (E62.10)', () => {
  it('banner: one real click on its own close control, through executeTool and the gates', async () => {
    const { run, rows, profile } = setup('banner', BANNER);
    await runLoop(run.ctx as never, profile as never);
    // Mark 3 ("Close") at its centre; never "Reject all" (a never-click word) and never the link D1 named.
    expect(clicks(run)).toEqual([expect.objectContaining({ type: 'click_at', x: 150, y: 205 })]);
    const step = run.store.rows().find((r) => r.action === 'click_at')!;
    expect((step as unknown as { reasoning?: string }).reasoning).toBe(DECISION_BANNER_REASON);
    expect(rows.find((r) => r.point === 'd3')).toMatchObject({ answer: 'banner', acted: true, live: true, tool: 'click_mark', seq: step.seq, handBack: null });
    expect(rows.find((r) => r.point === 'd1')).toMatchObject({ acted: false });
  });

  it('banner with no close control, or two: nothing is clicked, the round is the LLM\'s', async () => {
    for (const marks of [[mk(1, 'link', 'Billing'), mk(4, 'button', 'Reject all')], [...BANNER, mk(6, 'button', 'Dismiss')]]) {
      const { run, rows, profile } = setup('banner', marks);
      await runLoop(run.ctx as never, profile as never);
      expect(clicks(run)).toEqual([]);
      expect(rows.find((r) => r.point === 'd3')).toMatchObject({ acted: false, handBack: 'not_routine' });
    }
  });

  it('sign_in starts the host\'s routine hook when bound and applying; otherwise the LLM\'s', async () => {
    const applied = setup('sign_in', BANNER);
    let asked = 0;
    applied.run.ctx.ext.hooks.signInPage = async () => (asked++, '(This is the sign-in page of example.test.)');
    await runLoop(applied.run.ctx as never, applied.profile as never);
    expect(asked).toBe(1);
    expect(clicks(applied.run)).toEqual([]);
    expect(applied.rows.find((r) => r.point === 'd3')).toMatchObject({ acted: true, tool: D3_SIGN_IN_ROUTINE, handBack: null });

    const notApplying = setup('sign_in', BANNER);
    notApplying.run.ctx.ext.hooks.signInPage = async () => null;
    await runLoop(notApplying.run.ctx as never, notApplying.profile as never);
    expect(notApplying.rows.find((r) => r.point === 'd3')).toMatchObject({ acted: false, handBack: 'not_routine' });

    // No hook: the Knowledge Graph is not used for the run (or the owner has no routine).
    const unbound = setup('sign_in', BANNER);
    delete unbound.run.ctx.ext.hooks.signInPage;
    await runLoop(unbound.run.ctx as never, unbound.profile as never);
    expect(unbound.rows.find((r) => r.point === 'd3')).toMatchObject({ acted: false, handBack: 'not_routine' });
  });

  it('captcha and error are the LLM\'s; in shadow a banner is not closed', async () => {
    for (const page of ['captcha', 'error']) {
      const { run, rows, profile } = setup(page, BANNER);
      await runLoop(run.ctx as never, profile as never);
      expect(clicks(run)).toEqual([]);
      expect(rows.find((r) => r.point === 'd3')).toMatchObject({ acted: false, handBack: 'page_type' });
    }
    const shadow = setup('banner', BANNER, []);
    await runLoop(shadow.run.ctx as never, shadow.profile as never);
    expect(clicks(shadow.run)).toEqual([]);
    expect(shadow.rows.find((r) => r.point === 'd3')).toMatchObject({ acted: false, handBack: 'shadow', tool: 'click_mark' });
  });

  it('the routes are ids we built; the close control is chosen by its whole label only', () => {
    const run = fakeBrowserRun();
    run.ctx.ext.state.marks = new Map(BANNER.map((m) => [m.n, m]));
    run.ctx.ext.state.view = { screen: 'page', marks: BANNER, url: 'https://x.test/' } as never;
    expect(browserDecisionProfile.action(run.ctx, D3_CLOSE_BANNER)).toMatchObject({ kind: 'click', name: 'click_mark', args: { n: 3, reason: DECISION_BANNER_REASON } });
    expect(bannerCloseMark(parseDecisionMarks([mk(1, 'button', 'Close this and delete my account')])!)).toBeNull();
    expect(bannerCloseMark(parseDecisionMarks([mk(1, 'button', '×')])!)?.n).toBe(1);
  });
});
