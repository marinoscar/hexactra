// E62.10 (#1405) against a real database: the first decision points that act.
// - Live D3, banner: the run's snapshot lists `d3` (resolved at run start from LIVE_POINTS and test-only calibrated thresholds); the
//   decision model reads the page as a banner, and the banner's own close control is clicked through `executeTool` (the fabric receives one
//   real click at it); the row and the step's decider say decision_model; the LLM never clicked.
// - The same page in shadow (the production table: provisional): nothing is clicked by the decision model, the row says not_calibrated.
// - LIVE_POINTS and the run-start rule: the production thresholds make nothing live; only `decision_model` gets live points.
import type { AiService } from '@marinoscar/platform-api/ai';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { decisionThresholdsFor } from '@marinoscar/hexactra-agent';
import { FakeDecisionPort, TEST_DECISION_THRESHOLDS } from '@marinoscar/hexactra-agent/testing';

import { DecisionGateService } from '../src/decision-model/decision-gate.service';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { LIVE_POINTS, resolveLivePoints } from '../src/decision-model/live-points';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { TasksService } from '../src/tasks/tasks.service';
import { fakeSecretsFabric } from './support/fake-secrets-fabric';

let app: NestFastifyApplication;
let prisma: PrismaService;
let gateService: DecisionGateService;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  gateService = app.get(DecisionGateService, { strict: false });
  app.get(DecisionKeyStatusService, { strict: false }).source = { sourceForSystem: async () => 'org' } as never;
});
afterAll(async () => {
  if (app) await adminSwitch(false);
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `dl-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
let admin: Session;
async function adminSwitch(enabled: boolean) {
  admin ??= await login('admin', 'admin');
  const r = await app.inject({ method: 'PUT', url: '/api/admin/decision-model', headers: { authorization: `Bearer ${admin.token}` }, payload: { enabled } });
  expect(r.statusCode).toBe(200);
}

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> };
type Req = { tools: Tool[]; onStep?: (s: unknown) => void; input: unknown; [k: string]: unknown };
function scriptedAi(scripts: Call[][]) {
  const runTools = jest.fn(async (req: Req) => {
    let step = 0;
    for (const [name, args] of scripts.shift() ?? []) {
      const t = req.tools.find((x) => x.tool.name === name);
      if (t) await t.execute(args, { userId: 'u' });
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, runTools };
}
const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };

const PLAN: Call = ['plan', { items: [{ id: null, text: 'Open the bills page', status: 'doing' }], update: null }];
const DONE: Call[] = [
  ['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }] }],
  ['finish', { success: true, result: 'Done.' }],
];

const banner = () =>
  new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 110, answers: { d1_next: { value: '1', p: 0.97 }, d1_fits: { value: 'yes', p: 0.95 }, d3_page_type: { value: 'banner', p: 0.98 } } });

/** One run over the fake fabric: a page with a Bills link under an app banner whose own close control is a "Close" button. */
async function runOnce(userId: string, port: FakeDecisionPort, thresholds: typeof TEST_DECISION_THRESHOLDS) {
  const run = await prisma.forUser({ userId }).run.create({ data: { userId, goal: 'Open the bills page' } });
  const fabric = fakeSecretsFabric('https://shop.example.test/account');
  fabric.state.screenshots = true;
  fabric.page.inputs = [
    { selector: 'a#bills', tag: 'a' },
    { selector: 'button#close', tag: 'button' },
    { selector: 'button#get-app', tag: 'button' },
  ];
  fabric.page.fields = { 'a#bills': 'Bills', 'button#close': 'Close', 'button#get-app': 'Install the app' };
  const s = scriptedAi([[PLAN], DONE]);
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const runner = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, s.ai, notifier as never, questions);
  // The run-start rule (E62.10), with the thresholds this spec gives: what `RunAgentModeService.forRunStart` returns for decision_model.
  runner.agentModes = { forRunStart: async () => ({ mode: 'decision_model', source: 'run', live: resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna', thresholds }) }) } as never;
  let reads = 0;
  runner.decisionGate = {
    backendPort: () => port,
    identity: () => gateService.identity(),
    // One decision-model round (the real kill switch), then the LLM finishes.
    enabled: async (orgId: string | null) => reads++ === 0 && (await gateService.enabled(orgId)),
    record: (who: never, rows: never) => gateService.record(who, rows),
    thresholds,
  } as never;
  const outcome = await runner.advance(run.id, userId, null);
  const snap = (await prisma.run.findUniqueOrThrow({ where: { id: run.id }, select: { policySnapshot: true } })).policySnapshot as { decisionModel?: { live?: string[] } };
  const steps = await prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
  const rows = await prisma.dmDecision.findMany({ where: { runId: run.id }, orderBy: [{ round: 'asc' }, { point: 'asc' }] });
  return { runId: run.id, outcome, actions: fabric.actions, steps, rows, snap, requests: s.runTools.mock.calls.length };
}

const clicks = (actions: Record<string, unknown>[]) => actions.filter((a) => a.type === 'click_at' || a.type === 'click');

describe('live decision points, low risk first (E62.10)', () => {
  let owner: Session;
  beforeAll(async () => {
    owner = await login('owner');
    await adminSwitch(true);
  });

  it('live D3: a banner is closed with its own close control, by a real click through executeTool', async () => {
    const r = await runOnce(owner.userId, banner(), TEST_DECISION_THRESHOLDS);
    expect(r.snap.decisionModel?.live).toEqual(['d1', 'd2', 'd3', 'judge']);
    expect(r.outcome).toBe('succeeded');
    // Mark 2 ("Close") at its centre: one real click; never the "Install the app" button or the link D1 named.
    expect(clicks(r.actions)).toEqual([expect.objectContaining({ type: 'click_at', x: 60, y: 50 })]);
    expect(r.requests).toBe(2);
    const acted = r.rows.filter((x) => x.acted);
    expect(acted).toEqual([expect.objectContaining({ point: 'd3', answer: 'banner', live: true, handBack: null, tool: 'click_mark', backend: 'openai', modelVersion: 'gpt-6-luna', latencyMs: 110 })]);
    const step = r.steps.find((s) => s.seq === acted[0]!.seq)!;
    expect(step).toMatchObject({ action: 'click_at', ok: true });
    expect([...(await gateService.deciders(owner.userId, r.runId)).entries()]).toEqual([[step.seq, 'decision_model']]);
    // D1 was asked alongside and did not act: the page type routes first (D1 is live since E62.11, and acts only on ordinary content).
    expect(r.rows.find((x) => x.point === 'd1')).toMatchObject({ acted: false, live: true });
  });

  it('with the raw calibrated table (provisional) nothing is live: the snapshot lists no point and the banner is the LLM\'s', async () => {
    const r = await runOnce(owner.userId, banner(), decisionThresholdsFor);
    expect(r.snap.decisionModel).toBeDefined();
    expect(r.snap.decisionModel!.live).toBeUndefined();
    expect(clicks(r.actions)).toEqual([]);
    expect(r.rows.find((x) => x.point === 'd3')).toMatchObject({ acted: false, live: false, handBack: 'not_calibrated' });
    expect(await gateService.deciders(owner.userId, r.runId)).toEqual(new Map());
  });

  it('LIVE_POINTS is d1, d2, d3 and judge (E62.11 added d1 and d2); only decision_model gets live points, and only calibrated ones', () => {
    expect([...LIVE_POINTS]).toEqual(['d1', 'd2', 'd3', 'judge']);
    // E62.18 (#1471): by default a decision-model run acts on the row's τ before calibration (ACTING_THRESHOLDS).
    expect(resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna' })).toEqual(['d1', 'd2', 'd3', 'judge']);
    // The raw calibrated table (provisional) still makes nothing live: what a test passes to see the gate's provisional rule.
    expect(resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna', thresholds: decisionThresholdsFor })).toEqual([]);
    expect(resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna', thresholds: TEST_DECISION_THRESHOLDS })).toEqual(['d1', 'd2', 'd3', 'judge']);
    expect(resolveLivePoints({ mode: 'compare', backend: 'openai', model: 'gpt-6-luna', thresholds: TEST_DECISION_THRESHOLDS })).toEqual([]);
    expect(resolveLivePoints({ mode: 'standard', backend: 'openai', model: 'gpt-6-luna', thresholds: TEST_DECISION_THRESHOLDS })).toEqual([]);
    // A version without a row (another model) is never live.
    expect(resolveLivePoints({ mode: 'decision_model', backend: 'cloudflare-clef', model: 'clef-flash', thresholds: TEST_DECISION_THRESHOLDS })).toEqual([]);
    // A row provisional for one point keeps that point in shadow.
    expect(resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna', thresholds: () => ({ d1: 0.9, d3: 0.9, judge: 0.9, provisional: ['judge'], source: 't' }) })).toEqual(['d1', 'd2', 'd3']);
  });
});
