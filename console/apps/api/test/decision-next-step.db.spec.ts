// E62.11 (#1406) against a real database: live next-step decisions (D1, D2), with the live points resolved at run start from LIVE_POINTS
// and test-only calibrated thresholds (the production row is provisional until E62.7, so nothing here acts in production yet).
// - A live D1 click runs through `executeTool` (one real click at the mark), its row says decision_model, and so does the step's decider.
// - Stop between two live D1 steps: the owner's Stop arrives after the first; the second is never asked, never run; the run is cancelled.
// - A control that submits a form (a `<button>` the page describes as submit) is never clicked by the decision model: commit_class.
// - The production thresholds: D1 is not live; its answer is recorded as not_calibrated and the LLM decides.
import type { AiService } from '@marinoscar/platform-api/ai';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { decisionThresholdsFor } from '@marinoscar/hexactra-agent';
import { FakeDecisionPort, TEST_DECISION_THRESHOLDS } from '@marinoscar/hexactra-agent/testing';

import { DecisionGateService } from '../src/decision-model/decision-gate.service';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { resolveLivePoints } from '../src/decision-model/live-points';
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
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `dn-${name}-${stamp}@example.test`, role } });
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

const port = (d1: string) =>
  new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 90, answers: { d1_next: { value: d1, p: 0.97 }, d1_fits: { value: 'yes', p: 0.95 }, d2_landed: { value: 'yes', p: 0.95 }, d3_page_type: { value: 'content', p: 0.97 } } });

type Binding = { backendPort: () => FakeDecisionPort; identity: () => unknown; enabled: (orgId: string | null) => Promise<boolean>; record: (who: never, rows: never) => Promise<void>; thresholds: typeof TEST_DECISION_THRESHOLDS };

/**
 * One run over the fake fabric: Bills (mark 1), Help (mark 2), a "Continue" button (mark 3) and a "Submit" button (mark 4). `rounds`:
 * how many rounds the kill switch reads on (then the LLM finishes). `onActed`: called after each round's rows are kept.
 */
async function runOnce(userId: string, o: { port: FakeDecisionPort; thresholds?: typeof TEST_DECISION_THRESHOLDS; rounds?: number; continueSubmits?: boolean; onActed?: (runId: string, n: number) => Promise<void> }) {
  const thresholds = o.thresholds ?? TEST_DECISION_THRESHOLDS;
  const run = await prisma.forUser({ userId }).run.create({ data: { userId, goal: 'Open the bills page' } });
  const fabric = fakeSecretsFabric('https://shop.example.test/account');
  fabric.state.screenshots = true;
  fabric.page.inputs = [
    { selector: 'a#bills', tag: 'a' },
    { selector: 'a#help', tag: 'a' },
    { selector: 'button#continue', tag: 'button' },
    { selector: 'button#go', tag: 'button' },
  ];
  fabric.page.fields = { 'a#bills': 'Bills', 'a#help': 'Help', 'button#continue': 'Continue', 'button#go': 'Submit' };
  // What the page says about the control under mark 3's centre (the describe script: a `<button>` in a form is `submit`).
  if (o.continueSubmits) fabric.targets.set('60,80', { tag: 'button', label: 'Continue', inputType: 'submit', formAction: '/statements/filter' });
  const s = scriptedAi([[PLAN], DONE]);
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const runner = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, s.ai, notifier as never, questions);
  runner.agentModes = { forRunStart: async () => ({ mode: 'decision_model', source: 'run', live: resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna', thresholds }) }) } as never;
  let reads = 0;
  let acted = 0;
  const binding: Binding = {
    backendPort: () => o.port,
    identity: () => gateService.identity(),
    enabled: async (orgId) => reads++ < (o.rounds ?? 1) && (await gateService.enabled(orgId)),
    record: async (who, rows) => {
      await gateService.record(who, rows);
      if ((rows as unknown as { acted: boolean }[]).some((r) => r.acted)) await o.onActed?.(run.id, ++acted);
    },
    thresholds,
  };
  runner.decisionGate = binding as never;
  const outcome = await runner.advance(run.id, userId, null);
  const snap = (await prisma.run.findUniqueOrThrow({ where: { id: run.id }, select: { policySnapshot: true } })).policySnapshot as { decisionModel?: { live?: string[] } };
  const steps = await prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
  const rows = await prisma.dmDecision.findMany({ where: { runId: run.id }, orderBy: [{ round: 'asc' }, { point: 'asc' }] });
  const status = (await prisma.run.findUniqueOrThrow({ where: { id: run.id }, select: { status: true } })).status;
  return { runId: run.id, outcome, status, actions: fabric.actions, steps, rows, snap, requests: s.runTools.mock.calls.length };
}

const clicks = (actions: Record<string, unknown>[]) => actions.filter((a) => a.type === 'click_at' || a.type === 'click');

describe('live next-step decisions: D1 and D2 (E62.11)', () => {
  let owner: Session;
  beforeAll(async () => {
    owner = await login('owner');
    await adminSwitch(true);
  });

  it('a live D1 click goes through executeTool and is recorded with decider decision_model; D2 is asked about it next round', async () => {
    let n = 0;
    const p = port('1');
    const r = await runOnce(owner.userId, {
      port: p,
      rounds: 2,
      onActed: async () => {
        n += 1;
        p.answer('d1_next', { value: '2', p: 0.97 });
      },
    });
    expect(r.snap.decisionModel?.live).toEqual(['d1', 'd2', 'd3', 'judge']);
    expect(r.outcome).toBe('succeeded');
    // Two decision-model clicks (Bills, then Help), each a real click at its mark's centre; the LLM planned and finished.
    expect(clicks(r.actions)).toEqual([expect.objectContaining({ type: 'click_at', x: 60, y: 20 }), expect.objectContaining({ type: 'click_at', x: 60, y: 50 })]);
    expect(n).toBe(2);
    expect(r.requests).toBe(2);
    const acted = r.rows.filter((x) => x.acted);
    expect(acted.map((x) => [x.point, x.answer, x.live, x.handBack, x.tool])).toEqual([
      ['d1', '1', true, null, 'click_mark'],
      ['d1', '2', true, null, 'click_mark'],
    ]);
    const deciders = await gateService.deciders(owner.userId, r.runId);
    for (const a of acted) {
      expect(r.steps.find((s) => s.seq === a.seq)).toMatchObject({ action: 'click_at', ok: true });
      expect(deciders.get(a.seq)).toBe('decision_model');
    }
    // D2 asked about the first click in the second round: yes, live.
    expect(r.rows.filter((x) => x.point === 'd2').map((x) => [x.round, x.answer, x.live])).toEqual([[acted[1]!.round, 'yes', true]]);
  });

  it('Stop between two live D1 steps: the second is never asked or run, and the run is cancelled', async () => {
    const p = port('1');
    const r = await runOnce(owner.userId, {
      port: p,
      rounds: 5,
      // The owner presses Stop right after the first decision-model step; the decision model would pick Help next.
      onActed: async (runId) => {
        p.answer('d1_next', { value: '2', p: 0.97 });
        await app.get(TasksService).cancel(owner.userId, runId);
      },
    });
    expect(r.outcome).toBe('cancelled');
    expect(r.status).toBe('cancelled');
    expect(clicks(r.actions)).toEqual([expect.objectContaining({ type: 'click_at', x: 60, y: 20 })]);
    expect(p.calls).toHaveLength(1);
    expect(r.rows.filter((x) => x.acted)).toHaveLength(1);
    // Only the LLM's planning round: no LLM call after Stop either.
    expect(r.requests).toBe(1);
  });

  it('a control that submits a form is never clicked by the decision model, and "Submit" is never offered', async () => {
    const p = port('3');
    const r = await runOnce(owner.userId, { port: p, continueSubmits: true });
    expect(r.outcome).toBe('succeeded');
    expect(clicks(r.actions)).toEqual([]);
    expect(r.rows.find((x) => x.point === 'd1')).toMatchObject({ acted: false, answer: '3', handBack: 'commit_class', live: true });
    const options = (p.calls[0]!.questions.find((q) => q.id === 'd1_next#a') as { options: { id: string }[] }).options.map((o) => o.id).sort();
    expect(options).toEqual(['1', '2', '3', 'scroll', 'wait']);
    expect(await gateService.deciders(owner.userId, r.runId)).toEqual(new Map());
  });

  it('with the production thresholds (provisional) D1 is not live: recorded as not_calibrated, the LLM decides', async () => {
    const r = await runOnce(owner.userId, { port: port('1'), thresholds: decisionThresholdsFor });
    expect(r.snap.decisionModel!.live).toBeUndefined();
    expect(clicks(r.actions)).toEqual([]);
    expect(r.rows.find((x) => x.point === 'd1')).toMatchObject({ acted: false, live: false, handBack: 'not_calibrated' });
  });
});
