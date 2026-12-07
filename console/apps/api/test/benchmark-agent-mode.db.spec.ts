// E62.17 (#1460) against a real database: a benchmark arm runs in the agent mode its policy's setting names, in shadow, still isolated.
//  - Created: each arm's mode is read from the owner's settings once and frozen in the stored config (`agentModes`); an all-Standard
//    benchmark stores none; the API's config is unchanged.
//  - A trial of a decision-model arm: the run starter writes the mode into the trial's context; its first advance puts `decisionModel` in
//    the snapshot from that context only (a later change of the owner's settings changes nothing); the gate asks the decision model in
//    shadow and records `dm_decisions`, the masked round record and the trial's own `dm_runs` row; the LLM's actions are unchanged.
//  - The administrator's switch off when the trial starts: the trial runs Standard (`forced_standard`, `admin_off`), never fails.
//  - The scorecard and the report: the arm's mode and numbers (decision calls, D1 agreement with the LLM, latency, estimated cost);
//    a Standard-only benchmark's scorecard and report have none of it.
import type { AiService } from '@marinoscar/platform-api/ai';
import type { Job } from '@marinoscar/platform-api/jobs';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FakeDecisionPort } from '@marinoscar/hexactra-agent/testing';

import { buildBenchmarkReport } from '../src/benchmark/benchmark-report';
import { buildBenchmarkReportDefinition } from '../src/benchmark/benchmark-report.pdf';
import { BenchmarkRunStarter } from '../src/benchmark/benchmark-run-starter';
import { BenchmarkSiteAddress } from '../src/benchmark/benchmark-site-address';
import { readBenchmarkConfig } from '../src/benchmark/benchmark-config';
import { BENCHMARK_ADVANCE_JOB } from '../src/benchmark/benchmark.jobs';
import { DEFAULT_BENCHMARK_SETTINGS } from '../src/benchmark/benchmark.settings';
import { BenchmarksService } from '../src/benchmark/benchmarks.service';
import { ScorecardService } from '../src/benchmark/scorecard.service';
import { BenchmarkArmModeService } from '../src/decision-model/benchmark-arm-mode';
import { DecisionGateService } from '../src/decision-model/decision-gate.service';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { RunAgentModeService } from '../src/decision-model/run-agent-mode.service';
import { createApp } from '../src/main';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { benchmarkRunContext } from '../src/runner/host/run-limits';
import { TasksService } from '../src/tasks/tasks.service';
import { createGradedBenchmark } from './support/benchmark-fixtures';
import { fakeSecretsFabric } from './support/fake-secrets-fabric';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;
const created: string[] = [];
// The trial's site is the page the fake fabric shows, so the challenge site is the run's one allowed site.
const SITE_BASE = 'https://shop.example.test/benchmark';

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  // The backend has a key (the organisation's, as the AI settings would say): never a real one, never read.
  app.get(DecisionKeyStatusService, { strict: false }).source = { sourceForSystem: async () => 'org' } as never;
  jest.spyOn(app.get(BenchmarkSiteAddress), 'settingsNow').mockResolvedValue({ ...DEFAULT_BENCHMARK_SETTINGS, siteBaseUrl: SITE_BASE });
});
afterAll(async () => {
  if (app) await adminSwitch(false);
  if (created.length) {
    await prisma.benchmark.updateMany({ where: { id: { in: created }, status: { in: ['queued', 'running'] } }, data: { status: 'cancelled' } });
    await prisma.job.deleteMany({ where: { type: BENCHMARK_ADVANCE_JOB, subjectId: { in: created } } });
    await prisma.benchmark.deleteMany({ where: { id: { in: created } } });
  }
  jest.restoreAllMocks();
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'admin' = 'admin'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `bam-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
async function put(s: Session, url: string, payload: object) {
  const r = await app.inject({ method: 'PUT', url: `/api${url}`, headers: { authorization: `Bearer ${s.token}` }, payload });
  expect([url, r.statusCode]).toEqual([url, 200]);
}
let admin: Session;
async function adminSwitch(enabled: boolean) {
  admin ??= await login('admin');
  await put(admin, '/admin/decision-model', { enabled });
}

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> };
type Req = { tools: Tool[]; onStep?: (s: unknown) => void; input: unknown; [k: string]: unknown };
function scriptedAi(scripts: Call[][]) {
  const offered: string[][] = [];
  const runTools = jest.fn(async (req: Req) => {
    offered.push(req.tools.map((t) => t.tool.name));
    let step = 0;
    for (const [name, args] of scripts.shift() ?? []) {
      const t = req.tools.find((x) => x.tool.name === name);
      if (t) await t.execute(args, { userId: 'u' });
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, runTools, offered };
}
const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };

const PLAN: Call = ['plan', { items: [{ id: null, text: 'Open the bills page', status: 'doing' }, { id: null, text: 'Download the bill', status: null }], update: null }];
const DONE: Call[] = [
  ['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }, { id: 'p2', status: 'done', note: null }] }],
  ['finish', { success: true, result: 'Done.' }],
];
const scripts = (): Call[][] => [[PLAN, ['click', { selector: 'a#bills', reason: 'open the bills' }]], [['scroll', { dy: 300 }]], DONE];

/** Advances one run over the fake fabric with the application's agent modes and decision gate (the fake port behind the gate). */
async function advance(runId: string, userId: string, port: FakeDecisionPort) {
  const fabric = fakeSecretsFabric('https://shop.example.test/account');
  fabric.state.screenshots = true;
  fabric.page.inputs = [
    { selector: 'a#bills', tag: 'a' },
    { selector: 'a#help', tag: 'a' },
  ];
  fabric.page.fields = { 'a#bills': 'Bills', 'a#help': 'Help' };
  const s = scriptedAi(scripts());
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const runner = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, s.ai, notifier as never, questions);
  runner.agentModes = app.get(RunAgentModeService, { strict: false });
  const gate = app.get(DecisionGateService, { strict: false });
  runner.decisionGate = { backendPort: () => port, identity: () => gate.identity(), enabled: (orgId: string | null) => gate.enabled(orgId), record: (who: never, rows: never) => gate.record(who, rows) } as never;
  const outcome = await runner.advance(runId, userId, null);
  const run = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
  return { outcome, actions: fabric.actions, snapshot: run.policySnapshot as unknown as RunPolicySnapshot, offered: s.offered };
}

const port = (d1: string) =>
  new FakeDecisionPort({ backend: 'openai', model: 'gpt-6-luna', modelVersion: 'gpt-6-luna', latencyMs: 140, answers: { d1_next: { value: d1, p: 0.97 }, d1_fits: { value: 'yes', p: 0.95 }, d2_landed: { value: 'yes', p: 0.95 }, d3_page_type: { value: 'content', p: 0.97 } } });

describe('a benchmark arm runs in its policy agent mode (E62.17)', () => {
  let owner: Session;
  beforeAll(async () => {
    owner = await login('owner');
    await adminSwitch(true);
    await put(owner, '/me/decision-model', { enabled: true, defaultMode: 'standard' });
    await put(owner, '/agent-policies/builtin:balanced/decision-model', { agentMode: 'decision_model' });
  });

  it("freezes each arm's mode in the stored config when the benchmark is created; the API config is unchanged", async () => {
    const service = app.get(BenchmarksService);
    const b = await service.start({ id: owner.userId, activeOrgId: null }, { policies: [{ ref: 'builtin:economy' }, { ref: 'builtin:balanced', label: 'Balanced ( Decision )' }], challengeIds: ['nav-lookup'], trials: 1, profile: `bam-${stamp.slice(-6)}` });
    created.push(b.id);
    const row = await prisma.benchmark.findUniqueOrThrow({ where: { id: b.id } });
    expect(readBenchmarkConfig(row.config).agentModes).toEqual([{ ref: 'builtin:balanced', agentMode: 'decision_model', source: 'policy' }]);
    expect('agentModes' in b.config).toBe(false);
    expect(b.config.policies).toEqual([
      { ref: 'builtin:economy', label: 'Economy', recordVideo: false },
      { ref: 'builtin:balanced', label: 'Balanced ( Decision )', recordVideo: false },
    ]);

    // The run starter writes the mode into the decision-model arm's trial only; the Standard arm's trial carries the context as before.
    const trials = await prisma.benchmarkTrial.findMany({ where: { benchmarkId: b.id } });
    const config = readBenchmarkConfig(row.config);
    const starter = app.get(BenchmarkRunStarter);
    for (const t of trials) expect(await starter.start({ userId: owner.userId, orgId: null }, config, t)).toBe(true);
    const runs = await prisma.benchmarkTrial.findMany({ where: { benchmarkId: b.id }, select: { policyRef: true, run: { select: { context: true, trigger: true } } } });
    const ctx = (ref: string) => (runs.find((r) => r.policyRef === ref)!.run!.context as { benchmark: Record<string, unknown> }).benchmark;
    expect(ctx('builtin:balanced').agentMode).toEqual({ mode: 'decision_model', source: 'policy' });
    expect(ctx('builtin:balanced').captureRounds).toBe(true);
    expect(Object.keys(ctx('builtin:economy')).sort()).toEqual(['allowedDomains', 'benchmarkId', 'confirmRiskyActions', 'trialId']);
  });

  it('stores no arm mode for a benchmark whose arms are all Standard', async () => {
    const arms = app.get(BenchmarkArmModeService);
    expect(await arms.forBenchmark(owner.userId, null, ['builtin:economy', 'builtin:fast'])).toEqual([]);
    // Compare is not a benchmark mode: the arm runs Standard and says why.
    await put(owner, '/agent-policies/builtin:economy/decision-model', { agentMode: 'compare' });
    expect(await arms.forBenchmark(owner.userId, null, ['builtin:economy'])).toEqual([{ ref: 'builtin:economy', agentMode: 'standard', source: 'policy', reason: 'compare' }]);
    await put(owner, '/agent-policies/builtin:economy/decision-model', { agentMode: 'default' });
  });

  it("runs a decision-model arm's trial live from its frozen mode only (E62.18), records the decision model's rows, and keeps the trial isolated", async () => {
    const db = prisma.forUser({ userId: owner.userId });
    const context = benchmarkRunContext({ benchmarkId: '00000000-0000-4000-8000-00000000e621', trialId: '00000000-0000-4000-8000-00000000e622', allowedDomains: ['shop.example.test'], confirmRiskyActions: false, captureRounds: true, agentMode: { mode: 'decision_model', source: 'policy' } });
    const trial = await db.run.create({ data: { userId: owner.userId, goal: 'Open the bills page and download the bill', trigger: 'benchmark', origin: 'system', policyRef: 'builtin:balanced', policySource: 'run', context: context as never } });
    const standard = await db.run.create({ data: { userId: owner.userId, goal: 'Open the bills page and download the bill', trigger: 'benchmark', origin: 'system', policyRef: 'builtin:balanced', policySource: 'run', context: benchmarkRunContext({ ...context.benchmark, agentMode: undefined, captureRounds: false }) as never } });
    // The owner's settings now say Standard: the trial still runs its frozen mode.
    await put(owner, '/agent-policies/builtin:balanced/decision-model', { agentMode: 'standard' });
    try {
      const dm = await advance(trial.id, owner.userId, port('scroll'));
      const base = await advance(standard.id, owner.userId, port('scroll'));
      expect(dm.snapshot.decisionModel).toEqual({ mode: 'decision_model', source: 'policy', live: ['d1', 'd2', 'd3', 'judge'] });
      expect(base.snapshot.decisionModel).toBeUndefined();
      // E62.18 (#1471): the arm acts before calibration: every live point is on the trial's snapshot.
      expect((dm.snapshot as { decisionModel?: { live?: string[] } }).decisionModel?.live).toEqual(['d1', 'd2', 'd3', 'judge']);
      // Isolated as any trial: the same tools as the Standard trial, no connection or web search on the snapshot.
      expect(dm.offered[0]).toEqual(base.offered[0]);
      expect((dm.snapshot as { connections?: unknown }).connections).toBeUndefined();
      expect((dm.snapshot as { web?: unknown }).web).toBeUndefined();
      // The trial's own rows.
      expect(await db.dmRun.findFirst({ where: { runId: trial.id }, select: { agentMode: true, source: true, reason: true } })).toEqual({ agentMode: 'decision_model', source: 'policy', reason: null });
      const rows = await db.dmDecision.findMany({ where: { runId: trial.id } });
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some((r) => r.live)).toBe(true);
      expect(await db.dmRoundState.count({ where: { runId: trial.id } })).toBeGreaterThan(0);
      // The Standard trial records nothing at all.
      expect(await db.dmRun.count({ where: { runId: standard.id } })).toBe(0);
      expect(await db.dmDecision.count({ where: { runId: standard.id } })).toBe(0);
      expect(await db.dmRoundState.count({ where: { runId: standard.id } })).toBe(0);
    } finally {
      await put(owner, '/agent-policies/builtin:balanced/decision-model', { agentMode: 'decision_model' });
    }
  });

  it("runs Standard, and says why, when the administrator's switch is off as the trial starts", async () => {
    const db = prisma.forUser({ userId: owner.userId });
    const context = benchmarkRunContext({ benchmarkId: '00000000-0000-4000-8000-00000000e623', trialId: '00000000-0000-4000-8000-00000000e624', allowedDomains: ['shop.example.test'], confirmRiskyActions: false, agentMode: { mode: 'decision_model', source: 'policy' } });
    const trial = await db.run.create({ data: { userId: owner.userId, goal: 'Open the bills page', trigger: 'benchmark', origin: 'system', context: context as never } });
    await adminSwitch(false);
    try {
      const p = port('scroll');
      const r = await advance(trial.id, owner.userId, p);
      expect(r.snapshot.decisionModel).toBeUndefined();
      expect(r.outcome).toBe('succeeded');
      expect(p.calls).toHaveLength(0);
      expect(await db.dmRun.findFirst({ where: { runId: trial.id }, select: { agentMode: true, source: true, reason: true } })).toEqual({ agentMode: 'standard', source: 'forced_standard', reason: 'admin_off' });
    } finally {
      await adminSwitch(true);
    }
  });

  it("shows the arm's mode and numbers in the scorecard and the report; a Standard-only benchmark has none of it", async () => {
    const db = prisma.forUser({ userId: owner.userId });
    const context = benchmarkRunContext({ benchmarkId: '00000000-0000-4000-8000-00000000e625', trialId: '00000000-0000-4000-8000-00000000e626', allowedDomains: ['shop.example.test'], confirmRiskyActions: false, captureRounds: true, agentMode: { mode: 'decision_model', source: 'policy' } });
    const trial = await db.run.create({ data: { userId: owner.userId, goal: 'Open the bills page and download the bill', trigger: 'benchmark', origin: 'system', context: context as never } });
    await advance(trial.id, owner.userId, port('scroll'));
    // What the backend adapter counts per call (`DecisionUsageService`); the fake port behind the gate counts nothing itself.
    await db.dmRunUsage.create({ data: { runId: trial.id, userId: owner.userId, backend: 'openai', modelVersion: 'gpt-6-luna', calls: 2, failures: 0, inputTokens: 3000, estimatedCostUsd: 0.0006 } });

    const fixture = await createGradedBenchmark(prisma, owner.userId, {
      challengeIds: ['nav-lookup'],
      trials: 1,
      policies: [{ ref: 'builtin:economy', label: 'Economy' }, { ref: 'builtin:balanced', label: 'Balanced ( Decision )' }],
      result: (c) => (c.policyRef === 'builtin:balanced' ? { runId: trial.id } : undefined),
    });
    created.push(fixture.id);
    await prisma.benchmark.update({ where: { id: fixture.id }, data: { config: { ...fixture.config, agentModes: [{ ref: 'builtin:balanced', agentMode: 'decision_model', source: 'policy' }] } as never } });

    const card = await app.get(ScorecardService).scorecard(owner.userId, fixture.id);
    const economy = card.policies.find((p) => p.ref === 'builtin:economy')!;
    const balanced = card.policies.find((p) => p.ref === 'builtin:balanced')!;
    expect('decisionModel' in economy).toBe(false);
    const dm = balanced.decisionModel!;
    expect(dm).toMatchObject({ agentMode: 'decision_model', source: 'policy', reason: null, live: ['d1', 'd2', 'd3', 'judge'], trials: { decisionModel: 1, forcedStandard: 0 }, calls: 2, failures: 0, inputTokens: 3000, estimatedCostUsd: 0.0006, acted: 3 });
    const rows = await db.dmDecision.findMany({ where: { runId: trial.id } });
    expect(dm.rounds).toBe(new Set(rows.map((r) => r.round)).size);
    expect(dm.latencyMs.p50).toBe(140);
    // A stall row is recorded with nothing asked: the scorecard leaves it out.
    expect(dm.d1.asked).toBe(rows.filter((r) => r.point === 'd1' && r.handBack !== 'stall').length);
    // E62.18 (#1471): the arm acts, so its steps are the decision model's (`acted` above), and no round is left in shadow.
    expect(rows.filter((r) => r.acted)).toHaveLength(3);
    expect(rows.some((r) => r.handBack === 'shadow' || r.handBack === 'not_calibrated')).toBe(false);
    expect(dm.wouldAct.rounds).toBe(0);

    // The report carries the block in its scorecard; the PDF says the mode.
    const benchmark = await app.get(BenchmarksService).get(owner.userId, fixture.id);
    const report = buildBenchmarkReport({ benchmark, scorecard: card, trials: [], runs: new Map(), baseline: null, consoleVersion: '0.0.0-test', exportedAt: new Date() });
    expect(report.scorecard.policies.find((p) => p.ref === 'builtin:balanced')!.decisionModel).toEqual(dm);
    const pdf = JSON.stringify(buildBenchmarkReportDefinition(report));
    expect(pdf).toContain('Balanced ( Decision ): Agent mode: Decision model, live points: d1, d2, d3, judge');
    expect(pdf).toContain('D1 agreed with the LLM in');
    expect(pdf).toContain('took 3 steps');

    // A Standard-only benchmark: no block anywhere, in the scorecard, the report or the PDF.
    const plain = await createGradedBenchmark(prisma, owner.userId, { challengeIds: ['nav-lookup'], trials: 1, result: (c) => (c.policyRef === 'builtin:balanced' ? { runId: trial.id } : undefined) });
    created.push(plain.id);
    const plainCard = await app.get(ScorecardService).scorecard(owner.userId, plain.id);
    expect(JSON.stringify(plainCard)).not.toContain('decisionModel');
    const plainReport = buildBenchmarkReport({ benchmark: await app.get(BenchmarksService).get(owner.userId, plain.id), scorecard: plainCard, trials: [], runs: new Map(), baseline: null, consoleVersion: '0.0.0-test', exportedAt: new Date() });
    const plainPdf = JSON.stringify(buildBenchmarkReportDefinition(plainReport));
    expect(plainPdf).not.toContain('Decision model');
    expect(plainPdf).not.toContain('Agent mode');
  });
});
