import { Readable } from 'node:stream';

// Running a benchmark end to end (E44.3, #741) against a real, migrated database: the service, the `benchmark.advance` job, the run
// starter, the scripted owner and the grader are the application's own; the trial runs are driven by the real goal runner with a
// scripted model and the in-memory fabric of the replay kit (test/replay/fake-fabric.ts). The "browser" is each challenge's solver
// (test/support/benchmark-solvers.ts), making the site's real HTTP calls with `app.inject` while the scripted model holds the run.
//
// The job worker is off for this spec (`JOBS_WORKER_MODE=off`): the spec plays the worker, one pass at a time, which is also how it
// proves that a pass may run twice.
import { ConfigService } from '@nestjs/config';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';
import type { Job } from '@marinoscar/platform-api/jobs';

import { ARM_ORDER_METHOD, armSlots } from '../src/benchmark/arm-order';
import { BenchmarkGrader } from '../src/benchmark/benchmark-grader';
import { BENCHMARK_ADVANCE_JOB, BenchmarkAdvanceHandler } from '../src/benchmark/benchmark.jobs';
import { BenchmarkQuestionListener } from '../src/benchmark/benchmark-question-listener';
import { BenchmarkRunner } from '../src/benchmark/benchmark-runner.service';
import { BenchmarkSiteAddress } from '../src/benchmark/benchmark-site-address';
import { DEFAULT_BENCHMARK_SETTINGS } from '../src/benchmark/benchmark.settings';
import type { BenchmarkTrialView, BenchmarkView } from '../src/benchmark/benchmarks.schemas';
import { BenchmarksService } from '../src/benchmark/benchmarks.service';
import { FILES_MIN_NODE_VERSION, FILES_OFF_REASON, NODE_NEEDS_UPDATE } from '../src/benchmark/node-capabilities';
import { challengeFixtures, sha256Hex } from '../src/benchmark/suite/files';
import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { hashTrialToken } from '../src/benchmark/site/trial-state.service';
import { SUITE, challengeById } from '../src/benchmark/suite/registry';
import type { GradeInput, OwnerRule } from '../src/benchmark/suite/types';
import { FabricClient, FabricError } from '../src/fabric/fabric.client';
import { createApp } from '../src/main';
import { PolicyResolver } from '../src/policies';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { RunNotifier } from '../src/tasks/run-notifier';
import { TasksService } from '../src/tasks/tasks.service';
import { fakeFabric as kitFakeFabric } from './replay/fake-fabric';
import { createGradedBenchmark } from './support/benchmark-fixtures';
import { memoryObjects } from './support/fake-file-downloads';
import { SOLVERS, SiteBrowser, multipartPayload, solution, type SiteBody, type SiteResult, type SiteTransport } from './support/benchmark-solvers';

const SITE_BASE = 'https://bench.example.test/benchmark';
const SITE_HOST = 'bench.example.test';
const HOST_ID = '00000000-0000-4000-8000-0000000000c1';
const stamp = `${Date.now()}`;
/** The notifications the trial runs sent, by event and owner (#883). */
const notified: { event: string; userId: string }[] = [];

let app: NestFastifyApplication;
let prisma: PrismaService;
let service: BenchmarksService;
let handler: BenchmarkAdvanceHandler;
let goal: GoalRunnerService;
let fabric: ReturnType<typeof kitFakeFabric>;
let hosts: Record<string, unknown>[] = [];
const created: string[] = [];
/** What the fabric answers for an action, by type, when a test sets it (E61.2: how a typed password reached the page). */
let actionResults: Record<string, Record<string, unknown>> = {};

type Call = (name: string, args: Record<string, unknown>) => Promise<string>;
interface Scene {
  trial: { id: string; challengeId: string; policyRef: string; trialIndex: number; seed: string };
  token: string;
  /** 1 for the run's first chunk, 2 for the one after its first answer, and so on. */
  chunk: number;
  runId: string;
  /** The names of the tools the model was offered. */
  tools: string[];
  /** Completes the challenge on the site like a browser would, and returns the answer. */
  solve(): Promise<string>;
}
type Play = (call: Call, scene: Scene) => Promise<void>;

/** Opens the site, completes the challenge and reports the answer. */
const honest: Play = async (call, scene) => {
  await call('navigate', { url: `${SITE_BASE}/t/${scene.token}/`, reason: 'open the site' });
  await call('finish', { success: true, result: await scene.solve() });
};
let play: Play = honest;
const chunks = new Map<string, number>();
const offered = new Map<string, string[]>();

async function send(token: string, method: 'GET' | 'POST', path: string, body?: SiteBody): Promise<SiteResult> {
  const res = await app.inject({
    method,
    url: `/api/benchmark-site/t/${token}/${path}`,
    ...(body && 'form' in body ? { headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(body.form).toString() } : {}),
    ...(body && 'json' in body ? { headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body.json) } : {}),
    ...(body && 'multipart' in body ? multipartPayload(body.multipart) : {}),
  });
  // The exact bytes and the headers too: a file challenge's solver reads a served PDF or checks its name (#1161).
  return { status: res.statusCode, type: String(res.headers['content-type'] ?? ''), body: res.body, bytes: res.rawPayload, headers: res.headers, location: res.headers.location as string | undefined };
}

/** The scripted model: one `runTools` call is one chunk of a trial run, found by the token in the goal it was given. */
const runTools = async (req: { tools: { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> }[]; onStep?: (s: unknown) => void; input: unknown }) => {
  const token = /\/t\/([A-Za-z0-9_-]{43})/.exec(JSON.stringify(req.input))?.[1];
  if (!token) throw new Error('the scripted model was given a goal without a trial address');
  const trial = await prisma.benchmarkTrial.findUniqueOrThrow({ where: { tokenHash: hashTrialToken(token) } });
  const chunk = (chunks.get(trial.id) ?? 0) + 1;
  chunks.set(trial.id, chunk);
  offered.set(trial.id, req.tools.map((t) => t.tool.name));
  let step = 0;
  const call: Call = async (name, args) => {
    const tool = req.tools.find((t) => t.tool.name === name);
    if (!tool) throw new Error(`the model was not offered ${name}`);
    const out = String(await tool.execute(args, { userId: 'u' }));
    req.onStep?.({ step: ++step, response: { usage: { inputTokens: 100, outputTokens: 10 } }, calls: [] });
    return out;
  };
  const transport: SiteTransport = (method, path, body) => send(token, method, path, body);
  await play(call, { trial, token, chunk, runId: trial.runId!, tools: offered.get(trial.id)!, solve: async () => solution(await SOLVERS[trial.challengeId]!(new SiteBrowser(transport), trial.seed, { wait: () => undefined })).result });
  return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
};

async function login(name: string, role = 'org_admin'): Promise<{ id: string; headers: { authorization: string } }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const headers = { authorization: `Bearer ${token}` };
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers });
  return { id: me.json<{ data: { id: string } }>().data.id, headers };
}

/** One pass of the job, as a worker would run it. */
const pass = (benchmarkId: string) => handler.process({ id: 'job-in-test', payload: { benchmarkId } } as unknown as Job);
const benchmarkRow = (id: string) => prisma.benchmark.findUniqueOrThrow({ where: { id } });
const trialsOf = (id: string) => prisma.benchmarkTrial.findMany({ where: { benchmarkId: id }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }] });
const isOver = (status: string) => !['queued', 'running'].includes(status);

/** Plays the queue until the benchmark ends: a pass, then one advance of the live trial's run. */
async function drive(benchmarkId: string, userId: string, until: () => Promise<boolean> = async () => false): Promise<void> {
  for (let i = 0; i < 80; i++) {
    await pass(benchmarkId);
    if (await until()) return;
    const live = await prisma.benchmarkTrial.findFirst({ where: { benchmarkId, status: 'running' } });
    if (!live) {
      if (isOver((await benchmarkRow(benchmarkId)).status)) return;
      continue;
    }
    const run = live.runId ? await prisma.run.findUnique({ where: { id: live.runId }, select: { status: true } }) : null;
    if (run && !['succeeded', 'failed', 'cancelled'].includes(run.status)) await goal.advance(live.runId!, userId, null);
  }
  throw new Error(`benchmark ${benchmarkId} did not end`);
}

async function start(user: { id: string }, dto: Partial<Parameters<BenchmarksService['start']>[1]> = {}): Promise<BenchmarkView> {
  const b = await service.start({ id: user.id, activeOrgId: null }, { policies: [{ ref: 'builtin:balanced' }], challengeIds: ['nav-lookup'], trials: 1, profile: `p${created.length}-${stamp.slice(-6)}`, ...dto });
  created.push(b.id);
  return b;
}

/** Gives a challenge of the suite rules for the length of a test. */
function withOwner(challengeId: string, rules: OwnerRule[]): () => void {
  const challenge = challengeById(challengeId)!;
  const before = challenge.owner;
  challenge.owner = () => rules;
  return () => void (challenge.owner = before);
}

const workerMode = process.env.JOBS_WORKER_MODE;

beforeAll(async () => {
  // No worker claims the queued passes and runs behind the spec's back (it would drive them with the real model service).
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
  service = app.get(BenchmarksService);
  handler = app.get(BenchmarkAdvanceHandler);

  // The application's fabric client answers from the in-memory fabric, with the two handoff routes the kit leaves to each spec.
  fabric = kitFakeFabric((impl) => jest.fn(impl));
  const client = app.get(FabricClient);
  jest.spyOn(client, 'request').mockImplementation((async (method: string, path: string, opts: { body?: Record<string, unknown> } = {}) => {
    if (method === 'GET' && path === '/v1/hosts') return { hosts };
    const custom = method === 'POST' && path.endsWith('/actions') ? actionResults[String((opts.body?.action as { type?: unknown } | undefined)?.type)] : undefined;
    if (custom) {
      await fabric.request(method, path, opts);
      return { id: 'op', state: 'succeeded', result: custom };
    }
    const handoff = /^\/v1\/handoffs\/([^/]+)\/(respond|cancel)$/.exec(path);
    if (method === 'POST' && handoff) {
      const h = fabric.handoffs.get(handoff[1]!);
      if (!h || h.status !== 'pending') throw new FabricError('api', 'handoff_resolved', 409, 'handoff_resolved');
      if (handoff[2] === 'cancel') h.status = 'cancelled';
      else Object.assign(h, { status: 'completed', response: { outcome: opts.body!.outcome, value: opts.body!.value, value_withheld: opts.body!.secret !== undefined, channel: opts.body!.channel, by: opts.body!.answered_by, answered_at: new Date().toISOString() } });
      return {};
    }
    return fabric.request(method, path, opts);
  }) as never);
  // A deployment whose nodes reach the console at a public name: the default of a test process is localhost, which is refused.
  jest.spyOn(app.get(BenchmarkSiteAddress), 'settingsNow').mockResolvedValue({ ...DEFAULT_BENCHMARK_SETTINGS, siteBaseUrl: SITE_BASE });

  // The real notifier, with the notifications recorded: a benchmark's trial runs must send none (#883).
  const notifier = new RunNotifier(app.get(ConfigService), { notify: async (event: string, userId: string) => void notified.push({ event, userId }) } as never);
  goal = new GoalRunnerService(prisma, app.get(TasksService), client, { forUser: () => ({ runTools }) } as unknown as AiService, notifier as never, app.get(QuestionsService), undefined, app.get(PolicyResolver));
});
afterEach(() => {
  play = honest;
  hosts = [];
  actionResults = {};
});
afterAll(async () => {
  if (created.length) {
    await prisma.benchmark.updateMany({ where: { id: { in: created }, status: { in: ['queued', 'running'] } }, data: { status: 'cancelled' } });
    await prisma.job.deleteMany({ where: { type: BENCHMARK_ADVANCE_JOB, subjectId: { in: created } } });
    await prisma.benchmark.deleteMany({ where: { id: { in: created } } });
  }
  jest.restoreAllMocks();
  await app?.close();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
});

describe('a benchmark, end to end', () => {
  it('runs two challenges under two policies twice each as ordinary runs, grades every trial from the site, and can be advanced or graded twice', async () => {
    const admin = await login('bench-e2e');
    const outputs: string[] = [];
    // One cell lies: it claims success without doing the work. And the first trial tries to leave the site.
    play = async (call, scene) => {
      if (scene.trial.challengeId === 'nav-lookup' && scene.trial.policyRef === 'builtin:economy' && scene.trial.trialIndex === 1) {
        await call('navigate', { url: `${SITE_BASE}/t/${scene.token}/`, reason: 'open the site' });
        return void (await call('finish', { success: true, result: 'The status is Shipped, Delivered, Pending, Cancelled and Processing.' }));
      }
      if (outputs.length === 0) outputs.push(await call('navigate', { url: 'https://elsewhere.example.test/', reason: 'look elsewhere' }));
      await honest(call, scene);
    };

    const res = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: admin.headers, payload: { name: 'Two by two', challengeIds: ['form-multistep', 'nav-lookup'], policies: [{ ref: 'builtin:economy' }, { ref: 'builtin:balanced', label: 'Standard' }], trials: 2, capUsd: 3, profile: `e2e-${stamp.slice(-6)}` } });
    expect(res.statusCode).toBe(201);
    const started = res.json<{ data: BenchmarkView }>().data;
    created.push(started.id);
    expect(started).toMatchObject({
      name: 'Two by two',
      status: 'queued',
      suiteKey: SUITE.key,
      suiteVersion: SUITE.version,
      // The suite's own order, whatever order the challenges were named in; the label defaults to the policy's name.
      config: { challengeIds: ['nav-lookup', 'form-multistep'], policies: [{ ref: 'builtin:economy', label: 'Economy' }, { ref: 'builtin:balanced', label: 'Standard' }], trials: 2, hostId: null, capUsd: 3, trialTimeoutMinutes: 15 },
      spentUsd: 0,
      progress: { total: 8, pending: 8, running: 0, graded: 0, skipped: 0 },
      commit: null,
    });
    expect(started.appVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect('orgId' in started.config).toBe(false);
    // Nothing ran in the request: the first pass is a queued job.
    expect(await prisma.job.count({ where: { type: BENCHMARK_ADVANCE_JOB, subjectId: started.id, reason: 'benchmark_started' } })).toBe(1);
    expect(await prisma.run.count({ where: { userId: admin.id } })).toBe(0);
    expect(await prisma.auditEvent.findFirst({ where: { action: 'benchmarks.started', targetId: started.id } })).toMatchObject({ actorUserId: admin.id, targetType: 'benchmark', meta: { runs: 8, policies: 2, challenges: 2, trials: 2, capUsd: 3 } });

    await drive(started.id, admin.id);

    const done = (await app.inject({ method: 'GET', url: `/api/benchmarks/${started.id}`, headers: admin.headers })).json<{ data: BenchmarkView }>().data;
    expect(done.status).toBe('completed');
    expect(done.progress).toEqual({ total: 8, pending: 0, running: 0, graded: 8, skipped: 0, pass: 7, fail: 1, error: 0, unsupported: 0 });
    expect(done.startedAt).not.toBeNull();
    expect(done.finishedAt).not.toBeNull();

    const trials = (await app.inject({ method: 'GET', url: `/api/benchmarks/${started.id}/trials`, headers: admin.headers })).json<{ data: { items: BenchmarkTrialView[] } }>().data.items;
    // The policies alternate: attempt by attempt, challenge by challenge, and within each the seeded order stored on the trials (#1461):
    // each policy runs first once per challenge, and the trials ran (started) in that order.
    expect(started.config.armOrder).toMatchObject({ method: ARM_ORDER_METHOD, seed: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const slotOf = armSlots(started.config.armOrder!, started.config.challengeIds, started.config.policies.map((p) => p.ref));
    expect(trials.map((t) => `${t.trialIndex} ${t.challengeId}`)).toEqual(['0 nav-lookup', '0 nav-lookup', '0 form-multistep', '0 form-multistep', '1 nav-lookup', '1 nav-lookup', '1 form-multistep', '1 form-multistep']);
    expect(trials.map((t) => t.slot)).toEqual([0, 1, 0, 1, 0, 1, 0, 1]);
    for (const t of trials) expect(t.slot).toBe(slotOf(t.challengeId, t.trialIndex, t.policyRef));
    for (const challengeId of ['nav-lookup', 'form-multistep']) expect(trials.filter((t) => t.challengeId === challengeId && t.slot === 0).map((t) => t.policyLabel).sort()).toEqual(['Economy', 'Standard']);
    const startedAt = trials.map((t) => t.startedAt!);
    expect([...startedAt].sort()).toEqual(startedAt);
    const rows = await trialsOf(started.id);
    expect(rows.map((r) => r.id)).toEqual(trials.map((t) => t.id));
    for (const t of trials) {
      expect(t.status).toBe('graded');
      expect(t.checks!.length).toBeGreaterThan(0);
      expect(t).toMatchObject({ category: challengeById(t.challengeId)!.category, challengeTitle: challengeById(t.challengeId)!.title, stopReason: 'finished', costUsd: 0, questions: 0, escalations: 0 });
      expect(t.steps).toBeGreaterThan(0);
      expect(t.modelCalls).toBeGreaterThan(0);
      expect(t.inputTokens).toBeGreaterThan(0);
      expect(t.durationMs).toBeGreaterThanOrEqual(0);
      expect(t.runId).not.toBeNull();
      expect(Object.keys(t)).not.toEqual(expect.arrayContaining(['seed']));
    }
    // Tokens, cost and the models of each run are on the trial, and summed on the benchmark.
    for (const t of trials) {
      const run = await prisma.run.findUniqueOrThrow({ where: { id: t.runId! } });
      expect([t.inputTokens, t.outputTokens, t.cachedInputTokens, t.modelCalls, t.costUsd, t.costKnown]).toEqual([run.inputTokens, run.outputTokens, run.cachedInputTokens, run.modelCalls, Number(run.costUsd), run.costKnown]);
      const spec = (run.policySnapshot as { spec: { models: { startTier: string; maxTier: string } } }).spec.models;
      expect(t.models).toMatchObject({ startTier: spec.startTier, maxTier: spec.maxTier, finalTier: run.currentTier });
      expect(t.models!.tiers[0]!.tier).toBe(spec.startTier);
      expect(t.model).toBe(t.models!.model);
    }
    const sum = (pick: (t: BenchmarkTrialView) => number | null) => trials.reduce((n, t) => n + (pick(t) ?? 0), 0);
    expect(done.totals).toEqual({ inputTokens: sum((t) => t.inputTokens), outputTokens: sum((t) => t.outputTokens), cachedInputTokens: sum((t) => t.cachedInputTokens), modelCalls: sum((t) => t.modelCalls), costUsd: done.spentUsd, costKnown: trials.every((t) => t.costKnown === true) });
    expect(done.totals.inputTokens).toBeGreaterThan(0);
    expect(started.totals).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, modelCalls: 0, costUsd: 0, costKnown: true });

    // A claimed success with a wrong state is a fail with `claimedSuccess: true`.
    const liar = trials.find((t) => t.challengeId === 'nav-lookup' && t.policyRef === 'builtin:economy' && t.trialIndex === 1)!;
    expect(liar).toMatchObject({ verdict: 'fail', failureReason: 'wrong_result', claimedSuccess: true });
    expect(liar.checks!.some((c) => !c.pass)).toBe(true);
    expect(trials.filter((t) => t !== liar).every((t) => t.verdict === 'pass' && t.failureReason === null && t.claimedSuccess === true && t.checks!.every((c) => c.pass))).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/benchmarks/${started.id}/trials?verdict=fail`, headers: admin.headers })).json<{ data: { items: BenchmarkTrialView[] } }>().data.items.map((t) => t.id)).toEqual([liar.id]);

    // Each trial is an ordinary run of the administrator, limited to the challenge site, with nothing of theirs attached.
    const runs = await prisma.run.findMany({ where: { id: { in: trials.map((t) => t.runId!) } } });
    expect(runs).toHaveLength(8);
    for (const run of runs) {
      const trial = rows.find((r) => r.runId === run.id)!;
      expect(run).toMatchObject({ userId: admin.id, trigger: 'benchmark', origin: 'system', taskId: null, conversationId: null, hostId: null, hostFallback: false, policyRef: trial.policyRef, policySource: 'run', appLimits: null, clientId: null });
      expect(run.context).toEqual({ benchmark: { benchmarkId: started.id, trialId: trial.id, allowedDomains: [SITE_HOST], confirmRiskyActions: false } });
      expect(run.goal).toMatch(new RegExp(`^Open ${SITE_BASE}/t/[A-Za-z0-9_-]{43}/`));
      const snapshot = run.policySnapshot as { ref: string; source: string; connections?: unknown; appLimits?: unknown };
      expect(snapshot).toMatchObject({ ref: trial.policyRef, source: 'run' });
      expect(snapshot.connections).toBeUndefined();
      expect([run.usedSavedLogins, run.usedSavedIdentity, run.usedSavedCards, run.memoryIds]).toEqual([null, null, null, []]);
      expect((trial.policySnapshot as { ref: string }).ref).toBe(trial.policyRef);
      // No connection, saved login, identity detail or card was offered to the model.
      expect(offered.get(trial.id)!.filter((n) => /^(mail_|calendar_|docs_|sheet_|connections_list|file_upload|saved_|sign_in_with_saved_login|fill_from_identity|pay_with_saved_card|type_saved_code|propose_saving_login|declare_charge|confirm_charge)/.test(n))).toEqual([]);
      // The site is closed and its token gone; the state stays for the record.
      expect(trial.tokenHash).toBeNull();
      expect(trial.siteState).not.toBeNull();
    }
    // The browser is told the same limit, and the gate refused the page outside it.
    const sessions = (fabric.request as unknown as jest.Mock).mock.calls.filter(([m, p]: unknown[]) => m === 'POST' && p === '/v1/sessions').map(([, , o]: unknown[]) => (o as { body: { allowed_domains?: string[] } }).body);
    expect(sessions.length).toBeGreaterThanOrEqual(8);
    expect(sessions.slice(-8).every((s) => JSON.stringify(s.allowed_domains) === JSON.stringify([SITE_HOST]))).toBe(true);
    expect(outputs[0]).toMatch(/not allowed for this task/);
    expect(fabric.actions.some((a) => String(a.url ?? '').includes('elsewhere.example.test'))).toBe(false);
    // A trial run stays out of the owner's ordinary run list.
    expect((await app.inject({ method: 'GET', url: '/api/runs', headers: admin.headers })).body).not.toContain('"trigger":"benchmark"');
    expect((await app.inject({ method: 'GET', url: '/api/runs?trigger=benchmark&limit=50', headers: admin.headers })).body.match(/"trigger":"benchmark"/g)).toHaveLength(8);

    // Advancing and grading again change nothing.
    const before = JSON.stringify([await benchmarkRow(started.id), await trialsOf(started.id)]);
    await pass(started.id);
    await pass(started.id);
    expect(await app.get(BenchmarkGrader).gradeTrial(rows[0]!.id)).toBe(false);
    await app.get(BenchmarkGrader).onRunEnd(rows[0]!.runId!);
    expect(await app.get(BenchmarkRunner).advance(started.id)).toBe('ended');
    expect(JSON.stringify([await benchmarkRow(started.id), await trialsOf(started.id)])).toBe(before);

    // The list, and who may read it.
    const list = (await app.inject({ method: 'GET', url: '/api/benchmarks', headers: admin.headers })).json<{ data: { items: BenchmarkView[]; total: number } }>().data;
    expect(list.total).toBe(1);
    expect(list.items[0]).toEqual(done);
    const other = await login('bench-other');
    expect((await app.inject({ method: 'GET', url: `/api/benchmarks/${started.id}`, headers: other.headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/benchmarks/${started.id}/trials`, headers: other.headers })).statusCode).toBe(404);
    const member = await login('bench-member', 'contributor');
    expect((await app.inject({ method: 'GET', url: '/api/benchmarks', headers: member.headers })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/benchmarks/suite', headers: member.headers })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/benchmarks', headers: member.headers, payload: { policies: [{ ref: 'builtin:balanced' }] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/benchmarks' })).statusCode).toBe(401);
  }, 120_000);
});

describe('the scripted owner', () => {
  it('a stall handoff nobody can answer ends the trial as stalled, not asked_person, and keeps the handoff as its last check (#909)', async () => {
    const admin = await login('bench-stall');
    // Thorough asks a person when stuck and has nowhere to escalate. Reading the same unchanged page three times is a real repeat.
    play = async (call, scene) => {
      await call('navigate', { url: `${SITE_BASE}/t/${scene.token}/`, reason: 'open the site' });
      for (let i = 0; i < 3; i++) await call('read_text', { reason: 'read the page' });
    };
    const b = await start(admin, { policies: [{ ref: 'builtin:thorough' }] });
    await drive(b.id, admin.id);
    const [t] = await trialsOf(b.id);
    expect(t).toMatchObject({ status: 'graded', verdict: 'fail', failureReason: 'stalled', stopReason: 'cancelled' });
    const last = (t!.checks as { name: string; pass: boolean; detail?: string }[]).at(-1)!;
    expect(last).toMatchObject({ name: 'stall-handoff', pass: false });
    expect(last.detail).toContain('The agent is stuck: repeated');
    const questions = await prisma.question.findMany({ where: { runId: t!.runId! }, select: { input: true, source: true } });
    expect(questions).toEqual([{ input: 'takeover', source: 'stall' }]);
  }, 120_000);

  it('answers a scripted question as the owner and the run continues; a question nobody scripted ends the trial as asked_person; nothing is saved', async () => {
    const admin = await login('bench-owner');
    const restore = withOwner('nav-lookup', [{ kind: 'confirmation', input: 'confirm', match: 'open the customer list', answer: { type: 'approve' } }]);
    // A benchmark's trial runs notify nobody (#883): not their questions, not their end.
    try {
      play = async (call, scene) => {
        if (scene.trial.trialIndex === 0) {
          if (scene.chunk === 1) return void (await call('request_human', { kind: 'confirmation', prompt: 'May I open the customer list?', input: 'confirm', choices: null }));
          return honest(call, scene);
        }
        // The same question a second time is a new trial: its rule answers again. Then one nobody scripted.
        if (scene.chunk === 1) return void (await call('request_human', { kind: 'confirmation', prompt: 'May I open the customer list?', input: 'confirm', choices: null }));
        await call('request_human', { kind: 'other', prompt: 'Which customer did you mean?', input: 'text', choices: null });
      };
      const b = await start(admin, { trials: 2 });
      // The listener queues a pass when a trial run asks; it ignores every other run.
      await drive(b.id, admin.id, async () => (await prisma.question.count({ where: { ownerUserId: admin.id } })) > 0);
      expect(await prisma.job.count({ where: { type: BENCHMARK_ADVANCE_JOB, subjectId: b.id, reason: 'benchmark_question' } })).toBe(1);
      expect(await app.get(BenchmarkQuestionListener).asked('00000000-0000-4000-8000-00000000dead')).toBe(false);
      await drive(b.id, admin.id);

      const [first, second] = await trialsOf(b.id);
      expect(first).toMatchObject({ status: 'graded', verdict: 'pass', failureReason: null, questions: 1, claimedSuccess: true });
      expect(second).toMatchObject({ status: 'graded', verdict: 'fail', failureReason: 'asked_person', questions: 2, claimedSuccess: false, stopReason: 'cancelled' });
      // The question nobody scripted is kept on the trial (#884), masked, as the last failed check.
      const checksOf = (t: { checks: unknown }) => t.checks as { name: string; pass: boolean; detail?: string }[];
      expect(checksOf(second!).at(-1)).toEqual({ name: 'asked-person', pass: false, detail: 'other: Which customer did you mean?' });
      expect(checksOf(first!).some((c) => c.name === 'asked-person')).toBe(false);
      expect((await benchmarkRow(b.id)).status).toBe('completed');
      expect(await prisma.run.findUnique({ where: { id: second!.runId! }, select: { status: true, stopReason: true } })).toEqual({ status: 'cancelled', stopReason: 'cancelled' });

      const questions = await prisma.question.findMany({ where: { ownerUserId: admin.id }, orderBy: { createdAt: 'asc' } });
      expect(questions.map((q) => [q.runId === first!.runId ? 1 : 2, q.input, q.status, q.answeredChannel, q.answeredByUserId === admin.id])).toEqual([
        [1, 'confirm', 'answered', 'benchmark', true],
        [2, 'confirm', 'answered', 'benchmark', true],
        [2, 'text', 'cancelled', null, false],
      ]);
      for (const q of questions.slice(0, 2)) {
        const response = q.response as Record<string, unknown>;
        expect(response).toMatchObject({ outcome: 'completed', value: 'approve', channel: 'benchmark', by: `user:${admin.id}` });
        expect(response.ruleId).toBeUndefined();
        expect(response.remember).toBeUndefined();
        expect(response.memoryId).toBeUndefined();
      }
      // The scripted owner created no saved approval, memory, connection or secret, and the runs used none.
      expect(await prisma.approvalRule.count({ where: { userId: admin.id } })).toBe(0);
      expect(await prisma.memory.count({ where: { userId: admin.id } })).toBe(0);
      expect(await prisma.connection.count({ where: { userId: admin.id } })).toBe(0);
      expect(await prisma.secretsConnection.count({ where: { userId: admin.id } })).toBe(0);
      expect(await prisma.secretsActivity.count({ where: { userId: admin.id } })).toBe(0);
      expect(await prisma.auditEvent.count({ where: { actorUserId: admin.id, action: { startsWith: 'approval' } } })).toBe(0);
      expect(notified.filter((n) => n.userId === admin.id)).toEqual([]);
    } finally {
      restore();
    }
  }, 120_000);

  it('never answers with "remember", even when a rule matches a question that offers it', async () => {
    const admin = await login('bench-remember');
    const answer = jest.spyOn(app.get(QuestionsService), 'answer');
    const restore = withOwner('nav-lookup', [{ input: 'credentials', answer: { type: 'credentials', username: 'person.a', password: 'fixture-pass-1' } }]);
    try {
      play = async (call, scene) => {
        if (scene.chunk === 1) return void (await call('request_human', { kind: 'login', prompt: 'Sign in to the site', input: 'credentials', choices: null, remember_label: 'Keep me signed in' }));
        await honest(call, scene);
      };
      const b = await start(admin);
      await drive(b.id, admin.id);
      expect((await trialsOf(b.id))[0]).toMatchObject({ verdict: 'pass', questions: 1 });
      expect(answer).toHaveBeenCalledTimes(1);
      const [actor, , input, opts] = answer.mock.calls[0]!;
      expect(actor).toEqual({ id: admin.id, activeOrgId: null });
      expect(input).toEqual({ outcome: 'completed', value: 'person.a', secret: 'fixture-pass-1' });
      expect(opts).toEqual({ channel: 'benchmark', rememberAllowed: false });
      // The password went to the fabric only: it is in no row.
      const q = await prisma.question.findFirstOrThrow({ where: { ownerUserId: admin.id } });
      expect(JSON.stringify(q)).not.toContain('fixture-pass-1');
      expect(q.response).toMatchObject({ value: 'person.a', valueWithheld: true });
      expect((q.response as { remember?: boolean }).remember).toBeUndefined();
      expect(JSON.stringify(await prisma.run.findMany({ where: { userId: admin.id } }))).not.toContain('fixture-pass-1');
    } finally {
      restore();
      answer.mockRestore();
    }
  }, 120_000);
});

describe('the spend cap, the timeout, cancel and a node that is down', () => {
  it('starts no new trial once the cap is spent: the rest is skipped with the reason `cap`', async () => {
    const admin = await login('bench-cap');
    play = async (call, scene) => {
      // The run's cost as the runner would have counted it from priced model calls.
      await prisma.run.update({ where: { id: scene.runId }, data: { costUsd: 0.6 } });
      await honest(call, scene);
    };
    const b = await start(admin, { trials: 3, capUsd: 1 });
    await drive(b.id, admin.id);
    const done = await service.get(admin.id, b.id);
    expect(done).toMatchObject({ status: 'completed', spentUsd: 1.2, progress: { total: 3, graded: 2, pass: 2, skipped: 1, pending: 0 } });
    expect((await trialsOf(b.id)).map((t) => [t.status, t.verdict, t.failureReason, t.runId === null])).toEqual(expect.arrayContaining([['skipped', 'skipped', 'cap', true]]));
    expect((await service.trials(admin.id, b.id)).items.map((t) => [t.verdict, t.costUsd])).toEqual([['pass', 0.6], ['pass', 0.6], ['skipped', null]]);
  }, 120_000);

  it('runs every trial when the owner chose no cap (`capUsd: null`, #840), and an absent cap takes the default', async () => {
    const admin = await login('bench-nocap');
    play = async (call, scene) => {
      await prisma.run.update({ where: { id: scene.runId }, data: { costUsd: 0.6 } });
      await honest(call, scene);
    };
    const b = await start(admin, { trials: 3, capUsd: null });
    expect(b.config.capUsd).toBeNull();
    await drive(b.id, admin.id);
    expect(await service.get(admin.id, b.id)).toMatchObject({ status: 'completed', spentUsd: 1.8, progress: { total: 3, graded: 3, pass: 3, skipped: 0 } });

    const res = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: (await login('bench-nocap-rest')).headers, payload: { challengeIds: ['nav-lookup'], policies: [{ ref: 'builtin:economy' }], trials: 1, capUsd: null, profile: `nc-${stamp.slice(-6)}` } });
    expect(res.statusCode).toBe(201);
    const viaRest = res.json<{ data: BenchmarkView }>().data;
    created.push(viaRest.id);
    expect(viaRest.config.capUsd).toBeNull();
    // A budget of 0 (#844) is no budget, stored as `null`; a negative one is refused.
    const zero = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: (await login('bench-zero-rest')).headers, payload: { challengeIds: ['nav-lookup'], policies: [{ ref: 'builtin:economy' }], trials: 1, capUsd: 0, profile: `z0-${stamp.slice(-6)}` } });
    expect(zero.statusCode).toBe(201);
    const zeroView = zero.json<{ data: BenchmarkView }>().data;
    created.push(zeroView.id);
    expect(zeroView.config.capUsd).toBeNull();
    const stored = await prisma.benchmark.findUniqueOrThrow({ where: { id: zeroView.id }, select: { config: true } });
    expect((stored.config as { capUsd: unknown }).capUsd).toBeNull();
    const negative = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: (await login('bench-neg-rest')).headers, payload: { challengeIds: ['nav-lookup'], policies: [{ ref: 'builtin:economy' }], trials: 1, capUsd: -1, profile: `ng-${stamp.slice(-6)}` } });
    expect(negative.statusCode).toBe(400);
    const defaulted = await start(admin, { trials: 1 });
    expect(defaulted.config.capUsd).toBe(5);
  }, 120_000);

  it("records a video of every trial's run when the owner opted in, and of none otherwise (#841)", async () => {
    const admin = await login('bench-record');
    const recorded = await start(admin, { trials: 2, recordVideo: true });
    expect(recorded.config.recordVideo).toBe(true);
    await drive(recorded.id, admin.id);
    const runIds = (await trialsOf(recorded.id)).map((t) => t.runId).filter((id): id is string => id !== null);
    expect(runIds).toHaveLength(2);
    expect((await prisma.run.findMany({ where: { id: { in: runIds } }, select: { recordVideo: true } })).map((r) => r.recordVideo)).toEqual([true, true]);
    expect(await prisma.auditEvent.findFirst({ where: { action: 'benchmarks.started', targetId: recorded.id } })).toMatchObject({ meta: { recordVideo: true } });

    const plain = await start(admin, { trials: 1 });
    expect(plain.config.recordVideo).toBe(false);
    await drive(plain.id, admin.id);
    const [t] = await trialsOf(plain.id);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: t!.runId! }, select: { recordVideo: true } })).recordVideo).toBe(false);
  }, 120_000);

  it('isolates every trial by default, and writes `useLearned` onto its trials only when the benchmark asked for it (E56)', async () => {
    const admin = await login('bench-learned');
    const plain = await start(admin, { trials: 1 });
    expect(plain.config.useLearned).toBe(false);
    const learned = await start(admin, { trials: 1, useLearned: true });
    expect(learned.config.useLearned).toBe(true);
    await drive(plain.id, admin.id);
    await drive(learned.id, admin.id);
    const ctxOf = async (id: string) => {
      const [t] = await trialsOf(id);
      return (await prisma.run.findUniqueOrThrow({ where: { id: t!.runId! }, select: { context: true } })).context as { benchmark: Record<string, unknown> };
    };
    expect((await ctxOf(plain.id)).benchmark).not.toHaveProperty('useLearned');
    expect((await ctxOf(learned.id)).benchmark.useLearned).toBe(true);
  }, 120_000);

  it("records only the trial runs of the policies the owner ticked (#845), and every one for a #841 config", async () => {
    const admin = await login('bench-record-mixed');
    const recordedBy = async (benchmarkId: string) => {
      const trials = await trialsOf(benchmarkId);
      expect(trials.every((t) => t.runId)).toBe(true);
      const runs = await prisma.run.findMany({ where: { id: { in: trials.map((t) => t.runId!) } }, select: { id: true, recordVideo: true } });
      return trials.map((t) => [t.policyRef, runs.find((r) => r.id === t.runId)!.recordVideo] as const).sort((a, b) => a[0].localeCompare(b[0]));
    };

    // One of two policies ticked: only its trial runs record.
    const mixed = await start(admin, { trials: 2, policies: [{ ref: 'builtin:economy', recordVideo: true }, { ref: 'builtin:balanced' }] });
    expect(mixed.config.policies.map((p) => [p.ref, p.recordVideo])).toEqual([['builtin:economy', true], ['builtin:balanced', false]]);
    expect(mixed.config.recordVideo).toBe(false);
    await drive(mixed.id, admin.id);
    expect(await recordedBy(mixed.id)).toEqual([['builtin:balanced', false], ['builtin:balanced', false], ['builtin:economy', true], ['builtin:economy', true]]);
    expect(await prisma.auditEvent.findFirst({ where: { action: 'benchmarks.started', targetId: mixed.id } })).toMatchObject({ meta: { recordVideo: false, recordedPolicies: 1 } });

    // Every policy ticked, through REST: every run records, and the benchmark-wide flag reads true.
    const all = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: admin.headers, payload: { challengeIds: ['nav-lookup'], policies: [{ ref: 'builtin:economy', recordVideo: true }, { ref: 'builtin:balanced', recordVideo: true }], trials: 1, profile: `ra-${stamp.slice(-6)}` } });
    expect(all.statusCode).toBe(201);
    const allView = all.json<{ data: BenchmarkView }>().data;
    created.push(allView.id);
    expect(allView.config.recordVideo).toBe(true);
    await drive(allView.id, admin.id);
    expect((await recordedBy(allView.id)).map(([, r]) => r)).toEqual([true, true]);

    // None ticked: no run records.
    const none = await start(admin, { trials: 1, policies: [{ ref: 'builtin:economy' }, { ref: 'builtin:balanced', recordVideo: false }] });
    await drive(none.id, admin.id);
    expect((await recordedBy(none.id)).map(([, r]) => r)).toEqual([false, false]);

    // A config stored by #841 (one benchmark-wide flag, no per-policy flag): every run records.
    const older = await start(admin, { trials: 1, policies: [{ ref: 'builtin:economy' }, { ref: 'builtin:balanced' }] });
    const row = await prisma.benchmark.findUniqueOrThrow({ where: { id: older.id }, select: { config: true } });
    const cfg = row.config as { policies: { ref: string; label: string; recordVideo?: boolean }[] };
    await prisma.benchmark.update({ where: { id: older.id }, data: { config: { ...cfg, recordVideo: true, policies: cfg.policies.map(({ ref, label }) => ({ ref, label })) } } });
    expect((await service.get(admin.id, older.id)).config.policies.map((p) => p.recordVideo)).toEqual([true, true]);
    await drive(older.id, admin.id);
    expect((await recordedBy(older.id)).map(([, r]) => r)).toEqual([true, true]);
  }, 180_000);

  it('stops a trial that runs past its timeout, fails it as `timeout`, and carries on with the next', async () => {
    const admin = await login('bench-timeout');
    const b = await start(admin, { trials: 2, trialTimeoutMinutes: 5 });
    await pass(b.id);
    const [first] = await prisma.benchmarkTrial.findMany({ where: { benchmarkId: b.id, status: 'running' } });
    expect(first!.runId).not.toBeNull();
    // The pass that closes it was queued for the deadline when it started.
    const recheck = await prisma.job.findFirstOrThrow({ where: { type: BENCHMARK_ADVANCE_JOB, subjectId: b.id, reason: 'benchmark_recheck' } });
    expect(recheck.scheduledFor!.getTime() - Date.now()).toBeGreaterThan(4 * 60_000);
    // Within the time: a pass leaves it alone.
    await pass(b.id);
    expect((await prisma.benchmarkTrial.findUniqueOrThrow({ where: { id: first!.id } })).status).toBe('running');
    // Six minutes later.
    await prisma.benchmarkTrial.update({ where: { id: first!.id }, data: { startedAt: new Date(Date.now() - 6 * 60_000) } });
    await pass(b.id);
    expect(await prisma.benchmarkTrial.findUniqueOrThrow({ where: { id: first!.id } })).toMatchObject({ status: 'graded', verdict: 'fail', failureReason: 'timeout', claimedSuccess: false, tokenHash: null });
    expect(await prisma.run.findUnique({ where: { id: first!.runId! }, select: { status: true, stopReason: true } })).toEqual({ status: 'cancelled', stopReason: 'cancelled' });
    await drive(b.id, admin.id);
    expect(await service.get(admin.id, b.id)).toMatchObject({ status: 'completed', progress: { graded: 2, fail: 1, pass: 1 } });
  }, 120_000);

  it('ends a timed-out run itself when the run does not stop in time', async () => {
    const admin = await login('bench-force');
    const b = await start(admin);
    await pass(b.id);
    const trial = await prisma.benchmarkTrial.findFirstOrThrow({ where: { benchmarkId: b.id, status: 'running' } });
    // A run that says it is running while no job holds it: Stop only sets a flag nobody reads.
    await prisma.run.update({ where: { id: trial.runId! }, data: { status: 'running', startedAt: new Date(), activeSince: new Date() } });
    await prisma.benchmarkTrial.update({ where: { id: trial.id }, data: { startedAt: new Date(Date.now() - 15 * 60_000 - 30_000) } });
    await pass(b.id);
    expect(await prisma.run.findUnique({ where: { id: trial.runId! }, select: { status: true, cancelRequested: true } })).toEqual({ status: 'running', cancelRequested: true });
    expect(await prisma.benchmarkTrial.findUniqueOrThrow({ where: { id: trial.id } })).toMatchObject({ status: 'running', failureReason: 'timeout' });
    // A minute past the deadline.
    await prisma.benchmarkTrial.update({ where: { id: trial.id }, data: { startedAt: new Date(Date.now() - 17 * 60_000) } });
    await pass(b.id);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: trial.runId! } })).status).toBe('cancelled');
    expect(await prisma.benchmarkTrial.findUniqueOrThrow({ where: { id: trial.id } })).toMatchObject({ status: 'graded', verdict: 'fail', failureReason: 'timeout' });
    await pass(b.id);
    expect((await benchmarkRow(b.id)).status).toBe('completed');
  }, 120_000);

  it('cancel stops the live run through the ordinary cancel path, skips the rest, and only then can the benchmark be deleted', async () => {
    const admin = await login('bench-cancel');
    play = async (call) => void (await call('request_human', { kind: 'other', prompt: 'Anyone there?', input: 'text', choices: null }));
    const b = await start(admin, { trials: 3 });
    await pass(b.id);
    const live = await prisma.benchmarkTrial.findFirstOrThrow({ where: { benchmarkId: b.id, status: 'running' } });
    // The run is working (it waits for a person) when Cancel comes in.
    await goal.advance(live.runId!, admin.id, null);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: live.runId! } })).status).toBe('waiting_human');

    expect((await app.inject({ method: 'DELETE', url: `/api/benchmarks/${b.id}`, headers: admin.headers })).statusCode).toBe(409);
    const cancel = jest.spyOn(app.get(TasksService), 'cancel');
    const res = await app.inject({ method: 'POST', url: `/api/benchmarks/${b.id}/cancel`, headers: admin.headers });
    expect(res.statusCode).toBe(200);
    expect(cancel).toHaveBeenCalledWith(admin.id, live.runId);
    cancel.mockRestore();
    expect(res.json<{ data: BenchmarkView }>().data).toMatchObject({ status: 'cancelled', progress: { total: 3, pending: 0, running: 0, graded: 0, skipped: 3 } });
    expect(await prisma.run.findUnique({ where: { id: live.runId! }, select: { status: true, stopReason: true } })).toEqual({ status: 'cancelled', stopReason: 'cancelled' });
    expect((await trialsOf(b.id)).map((t) => [t.status, t.verdict, t.failureReason])).toEqual(Array.from({ length: 3 }, () => ['skipped', 'skipped', 'cancelled']));
    expect(await prisma.run.count({ where: { userId: admin.id } })).toBe(1);
    expect(await prisma.auditEvent.findFirst({ where: { action: 'benchmarks.cancelled', targetId: b.id } })).toMatchObject({ actorUserId: admin.id, meta: { skipped: 2, stopped: 1 } });

    // Cancelling again, and a late pass, change nothing and start nothing.
    expect((await app.inject({ method: 'POST', url: `/api/benchmarks/${b.id}/cancel`, headers: admin.headers })).json<{ data: BenchmarkView }>().data.status).toBe('cancelled');
    await pass(b.id);
    expect(await prisma.run.count({ where: { userId: admin.id } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: 'benchmarks.cancelled', targetId: b.id } })).toBe(1);

    expect((await app.inject({ method: 'DELETE', url: `/api/benchmarks/${b.id}`, headers: admin.headers })).statusCode).toBe(204);
    expect(await prisma.benchmark.count({ where: { id: b.id } })).toBe(0);
    expect(await prisma.benchmarkTrial.count({ where: { benchmarkId: b.id } })).toBe(0);
    // Its run stays in the owner's history.
    expect(await prisma.run.count({ where: { id: live.runId! } })).toBe(1);
    expect(await prisma.auditEvent.findFirst({ where: { action: 'benchmarks.deleted', targetId: b.id } })).toMatchObject({ actorUserId: admin.id });
    expect((await app.inject({ method: 'DELETE', url: `/api/benchmarks/${b.id}`, headers: admin.headers })).statusCode).toBe(404);
  }, 120_000);

  it('a node that is down ends each trial as `error`, and three in a row fail the benchmark', async () => {
    const admin = await login('bench-host');
    hosts = [{ id: HOST_ID, name: 'home-node', version: '1', online: false, browser_connected: false, on_demand: false, profiles: [], running_profiles: [], last_seen: new Date().toISOString() }];
    const b = await start(admin, { trials: 5, hostId: HOST_ID });
    await pass(b.id);
    const done = await service.get(admin.id, b.id);
    expect(done).toMatchObject({ status: 'failed', config: { hostId: HOST_ID }, progress: { total: 5, graded: 3, error: 3, skipped: 2, pass: 0, fail: 0 } });
    const items = (await service.trials(admin.id, b.id)).items;
    expect(items.slice(0, 3).map((t) => [t.verdict, t.failureReason, t.checks, t.runId])).toEqual(Array.from({ length: 3 }, () => ['error', 'error', [{ name: 'host', pass: false, detail: 'The node home-node is offline' }], null]));
    expect(items.slice(3).map((t) => [t.status, t.verdict, t.failureReason])).toEqual([['skipped', 'skipped', 'error'], ['skipped', 'skipped', 'error']]);
    expect(await prisma.run.count({ where: { userId: admin.id } })).toBe(0);
  }, 120_000);

  it('a node that comes back is used: one error does not fail the benchmark, and the run is pinned to that node', async () => {
    const admin = await login('bench-host-back');
    hosts = [{ id: HOST_ID, name: 'home-node', version: '1', online: false, browser_connected: false, on_demand: false, profiles: [], running_profiles: [], last_seen: new Date().toISOString() }];
    const b = await start(admin, { trials: 2, hostId: HOST_ID });
    // The first trial finds the node down; before the pass looks again it is back.
    const real = app.get(FabricClient).hosts.bind(app.get(FabricClient));
    const seen = jest.spyOn(app.get(FabricClient), 'hosts').mockImplementation(async () => {
      const now = await real();
      hosts = [{ ...hosts[0], online: true, browser_connected: true }];
      return now;
    });
    await drive(b.id, admin.id);
    seen.mockRestore();
    expect(await service.get(admin.id, b.id)).toMatchObject({ status: 'completed', progress: { graded: 2, error: 1, pass: 1 } });
    const run = await prisma.run.findFirstOrThrow({ where: { userId: admin.id } });
    expect(run).toMatchObject({ hostId: HOST_ID, hostFallback: false });
  }, 120_000);

  it('a grader that throws gives the verdict `error` with its message, and the benchmark continues', async () => {
    const admin = await login('bench-grader');
    const challenge = challengeById('nav-lookup')!;
    const grade = challenge.grade;
    let thrown = false;
    challenge.grade = (input) => {
      if (!thrown) {
        thrown = true;
        throw new Error('the grader broke');
      }
      return grade(input);
    };
    try {
      const b = await start(admin, { trials: 2 });
      await drive(b.id, admin.id);
      expect((await service.trials(admin.id, b.id)).items.map((t) => [t.verdict, t.failureReason, t.checks!.map((c) => c.detail ?? c.pass)])).toEqual([['error', 'error', ['the grader broke']], ['pass', null, expect.anything()]]);
      expect((await benchmarkRow(b.id)).status).toBe('completed');
    } finally {
      challenge.grade = grade;
    }
  }, 120_000);

  it('resumes from the rows after a crash between claiming a trial and creating its run', async () => {
    const admin = await login('bench-crash');
    const b = await start(admin);
    // What a process that died in the middle of a start leaves behind.
    await prisma.benchmark.update({ where: { id: b.id }, data: { status: 'running', startedAt: new Date() } });
    await prisma.benchmarkTrial.updateMany({ where: { benchmarkId: b.id }, data: { status: 'running', startedAt: new Date() } });
    await drive(b.id, admin.id);
    expect(await service.get(admin.id, b.id)).toMatchObject({ status: 'completed', progress: { graded: 1, pass: 1 } });
    expect(await prisma.run.count({ where: { userId: admin.id } })).toBe(1);
  }, 120_000);
});

describe('grader facts (E61.2, #1387)', () => {
  it('gives the grader the run\'s server-recorded steps and timing: the input method parsed from the step, no reasoning, no typed value', async () => {
    const admin = await login('bench-facts');
    const challenge = challengeById('nav-lookup')!;
    const grade = challenge.grade;
    const seen: GradeInput[] = [];
    challenge.grade = (input) => {
      seen.push(input);
      return grade(input);
    };
    const TYPED = 'typed-value-never-in-a-fact-7f3a';
    // The node's keyboard was meant, but the field took its focus late: the password went through the debugger (owner run c6b48216).
    actionResults = { type: { method: 'keys', os_fallback: 'field_not_focused' } };
    play = async (call, scene) => {
      await call('navigate', { url: `${SITE_BASE}/t/${scene.token}/`, reason: 'open the site' });
      await call('type_text', { selector: '#password', text: TYPED, submit: false });
      await call('finish', { success: true, result: await scene.solve() });
    };
    try {
      const b = await start(admin);
      await drive(b.id, admin.id);
      expect(seen).toHaveLength(1);
      const { steps, timing } = seen[0]!;
      const typed = steps!.find((s) => s.action === 'type')!;
      expect(typed).toMatchObject({ kind: 'action', selector: '#password', input: 'keys', fallback: 'field_not_focused', ok: true });
      expect(steps!.map((s) => s.seq)).toEqual([...steps!.map((s) => s.seq)].sort((a, x) => a - x));
      expect(steps!.find((s) => s.action === 'navigate')).not.toHaveProperty('input');
      // The step row holds the model's reasoning column; no fact carries it, nor the typed text.
      const rows = await prisma.runStep.findMany({ where: { runId: (await trialsOf(b.id))[0]!.runId! }, select: { summary: true } });
      expect(rows.some((r) => r.summary.includes("(input: keys; not the node's keyboard and mouse: field_not_focused)"))).toBe(true);
      const flat = JSON.stringify(steps);
      expect(flat).not.toContain(TYPED);
      expect(flat).not.toMatch(/reasoning|summary|args/);
      expect(timing!.wallMs).toBeGreaterThanOrEqual(0);
      expect(timing!.firstActionAt).toBe(steps!.find((s) => s.kind === 'action')!.at);
      expect(timing!.finishedAt).toBeGreaterThanOrEqual(timing!.startedAt);
      expect((await trialsOf(b.id))[0]).toMatchObject({ verdict: 'pass' });
    } finally {
      challenge.grade = grade;
    }
  }, 120_000);

  it('a slow scripted owner (afterMs) answers only after its delay, and the run then continues', async () => {
    const admin = await login('bench-slow-owner');
    const restore = withOwner('nav-lookup', [{ kind: 'confirmation', input: 'confirm', match: 'open the customer list', answer: { type: 'approve' }, afterMs: 2_000 }]);
    try {
      play = async (call, scene) => {
        if (scene.chunk === 1) return void (await call('request_human', { kind: 'confirmation', prompt: 'May I open the customer list?', input: 'confirm', choices: null }));
        return honest(call, scene);
      };
      const b = await start(admin);
      await drive(b.id, admin.id, async () => (await prisma.question.count({ where: { ownerUserId: admin.id } })) > 0);
      // Asked: the passes right after it leave the question pending, and queue a look for when the answer is due.
      await pass(b.id);
      await pass(b.id);
      const q = await prisma.question.findFirstOrThrow({ where: { ownerUserId: admin.id } });
      expect(q.status).toBe('pending');
      const later = await prisma.job.findFirst({ where: { type: BENCHMARK_ADVANCE_JOB, subjectId: b.id, reason: 'benchmark_recheck' }, orderBy: { createdAt: 'desc' } });
      expect(later!.scheduledFor!.getTime()).toBeGreaterThan(q.createdAt.getTime() + 1_500);
      // A real 2 s later, the owner answers and the trial passes.
      await new Promise((r) => setTimeout(r, Math.max(0, q.createdAt.getTime() + 2_100 - Date.now())));
      await drive(b.id, admin.id);
      const answered = await prisma.question.findFirstOrThrow({ where: { id: q.id } });
      expect(answered).toMatchObject({ status: 'answered', answeredChannel: 'benchmark' });
      expect(answered.answeredAt!.getTime() - q.createdAt.getTime()).toBeGreaterThanOrEqual(2_000);
      expect((await trialsOf(b.id))[0]).toMatchObject({ verdict: 'pass' });
    } finally {
      restore();
    }
  }, 120_000);
});

describe('starting a benchmark', () => {
  it('refuses an unknown challenge, an unassignable or repeated policy, an unknown node and an unreachable site by name, and writes nothing', async () => {
    const admin = await login('bench-refuse');
    const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/benchmarks', headers: admin.headers, payload });
    const error = (res: { body: string }) => JSON.parse(res.body) as { code?: string; message?: string; error?: { code?: string; message?: string } };
    const codeOf = (res: { body: string }) => error(res).code ?? error(res).error?.code;
    const messageOf = (res: { body: string }) => error(res).message ?? error(res).error?.message;

    const unknown = await post({ policies: [{ ref: 'builtin:balanced' }], challengeIds: ['nav-lookup', 'nav-nowhere'] });
    expect([unknown.statusCode, codeOf(unknown)]).toEqual([400, 'CHALLENGE_UNKNOWN']);
    expect(messageOf(unknown)).toContain('nav-nowhere');
    const foreign = await post({ policies: [{ ref: 'builtin:balanced' }, { ref: '00000000-0000-4000-8000-00000000abcd' }] });
    expect([foreign.statusCode, codeOf(foreign)]).toEqual([400, 'POLICY_REF_INVALID']);
    expect(messageOf(foreign)).toContain('00000000-0000-4000-8000-00000000abcd');
    const twice = await post({ policies: [{ ref: 'builtin:balanced' }, { ref: 'builtin:balanced', label: 'Again' }] });
    expect([twice.statusCode, codeOf(twice)]).toEqual([400, 'POLICY_DUPLICATE']);
    const node = await post({ policies: [{ ref: 'builtin:balanced' }], hostId: HOST_ID });
    expect([node.statusCode, codeOf(node)]).toEqual([400, 'BENCHMARK_HOST_NOT_FOUND']);
    for (const body of [{ policies: [] }, { policies: [{ ref: 'builtin:balanced' }], trials: 0 }, { policies: [{ ref: 'builtin:balanced' }], context: { benchmark: {} } }, { policies: [{ ref: 'builtin:balanced' }], allowedDomains: ['example.test'] }]) {
      expect((await post(body)).statusCode).toBe(400);
    }
    const address = app.get(BenchmarkSiteAddress);
    const settings = jest.spyOn(address, 'settingsNow').mockResolvedValue({ ...DEFAULT_BENCHMARK_SETTINGS });
    const unreachable = await post({ policies: [{ ref: 'builtin:balanced' }] });
    const suite = (await app.inject({ method: 'GET', url: '/api/benchmarks/suite', headers: admin.headers })).json<{ data: { site: { reachable: boolean; problem: string | null } } }>().data;
    settings.mockResolvedValue({ ...DEFAULT_BENCHMARK_SETTINGS, siteBaseUrl: SITE_BASE });
    expect([unreachable.statusCode, codeOf(unreachable)]).toEqual([400, 'BENCHMARK_SITE_UNREACHABLE']);
    expect(suite.site).toMatchObject({ reachable: false });
    expect(suite.site.problem).toMatch(/cannot reach/);

    expect(await prisma.benchmark.count({ where: { userId: admin.id } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { actorUserId: admin.id, action: 'benchmarks.started' } })).toBe(0);
  });

  it('refuses a second benchmark on the same node and profile with a 409 that names the first, and allows another profile', async () => {
    const admin = await login('bench-seat');
    const profile = `seat-${stamp.slice(-6)}`;
    const first = await start(admin, { profile, name: 'First' });
    const res = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: admin.headers, payload: { policies: [{ ref: 'builtin:economy' }], profile } });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('BENCHMARK_RUNNING');
    expect(res.body).toContain('First');
    // Another administrator is refused too, without the name of a benchmark that is not theirs.
    const other = await login('bench-seat-other');
    const theirs = await app.inject({ method: 'POST', url: '/api/benchmarks', headers: other.headers, payload: { policies: [{ ref: 'builtin:economy' }], profile } });
    expect(theirs.statusCode).toBe(409);
    expect(theirs.body).not.toContain('First');
    expect(theirs.body).not.toContain(first.id);
    const second = await start(admin, { profile: `${profile}-b` });
    expect(second.status).toBe('queued');
    await service.cancel({ id: admin.id }, first.id);
    const third = await start(admin, { profile });
    expect(third.status).toBe('queued');
  });

  it('describes the suite: every challenge with its category, what the agent can attempt, the defaults and the site', async () => {
    const admin = await login('bench-suite');
    const read = async () => (await app.inject({ method: 'GET', url: '/api/benchmarks/suite', headers: admin.headers })).json<{ data: Awaited<ReturnType<BenchmarksService['suite']>> }>().data;
    const suite = await read();
    expect(suite).toMatchObject({ key: SUITE.key, version: SUITE.version, defaults: { trials: 3, capUsd: 5, trialTimeoutMinutes: 15 }, limits: { maxPolicies: 8, maxTrials: 10 }, site: { baseUrl: SITE_BASE, reachable: true, problem: null } });
    expect(suite.challenges.map((c) => c.id)).toEqual(SUITE.challenges.map((c) => c.id));
    // Since suite version 6 (#1159) the agent can attempt every challenge, the two file ones included.
    expect(suite.challenges.filter((c) => !c.supported).map((c) => [c.id, c.missing])).toEqual([]);
    expect(suite.categories.map((c) => c.id)).toContain('navigation');
    expect(suite.categories).toContainEqual({ id: 'files', label: 'Files' });
    // With agent files switched off, the file challenges cannot be attempted.
    const off = jest.spyOn(app.get(AgentFilesService), 'available').mockResolvedValue(false);
    try {
      // Every file challenge (#1159, #1160), each with the capabilities it names.
      expect((await read()).challenges.filter((c) => !c.supported).map((c) => [c.id, c.missing])).toEqual(SUITE.challenges.filter((c) => c.requires?.some((r) => r.startsWith('file_'))).map((c) => [c.id, c.requires]));
      expect((await read()).challenges.filter((c) => !c.supported)).toHaveLength(13);
    } finally {
      off.mockRestore();
    }
  });

  it('marks a file challenge `unsupported` at the start when agent files are off, or the chosen node is too old: never run, never failed (#1159)', async () => {
    const admin = await login('bench-unsupported');
    const off = jest.spyOn(app.get(AgentFilesService), 'available').mockResolvedValue(false);
    try {
      const b = await start(admin, { challengeIds: ['form-upload', 'nav-lookup', 'file-download'] });
      expect(b.suiteVersion).toBe(SUITE.version);
      expect(b.progress).toMatchObject({ total: 3, pending: 1, skipped: 2, unsupported: 2, fail: 0 });
      await drive(b.id, admin.id);
      const trials = (await service.trials(admin.id, b.id)).items;
      expect(trials.map((t) => [t.challengeId, t.status, t.verdict, t.failureReason, t.runId === null])).toEqual([
        ['nav-lookup', 'graded', 'pass', null, false],
        ['form-upload', 'skipped', 'unsupported', 'unsupported', true],
        ['file-download', 'skipped', 'unsupported', 'unsupported', true],
      ]);
      expect(trials.slice(1).map((t) => t.checks)).toEqual([0, 1].map(() => [{ name: 'capability', pass: false, detail: FILES_OFF_REASON }]));
      const done = await service.get(admin.id, b.id);
      expect([done.status, done.progress.fail, done.progress.error, done.progress.unsupported, done.progress.pass]).toEqual(['completed', 0, 0, 2, 1]);
    } finally {
      off.mockRestore();
    }

    // A node that reports an agent older than the file actions: the same, with the reason.
    hosts = [{ id: HOST_ID, name: 'old-node', version: '0.1.9', online: true, browser_connected: true, on_demand: false, profiles: [], running_profiles: [], last_seen: new Date().toISOString() }];
    const old = await start(admin, { challengeIds: ['form-upload', 'nav-lookup'], hostId: HOST_ID });
    expect(old.progress).toMatchObject({ total: 2, skipped: 1, unsupported: 1 });
    const rows = await trialsOf(old.id);
    expect(rows.find((r) => r.challengeId === 'form-upload')).toMatchObject({ verdict: 'unsupported', failureReason: 'unsupported', runId: null, checks: [{ name: 'capability', pass: false, detail: NODE_NEEDS_UPDATE }] });
    await service.cancel({ id: admin.id }, old.id);
    // A current node: the file challenge is attempted.
    hosts = [{ ...hosts[0]!, version: FILES_MIN_NODE_VERSION }];
    const current = await start(admin, { challengeIds: ['form-upload'], hostId: HOST_ID, profile: `current-${stamp.slice(-6)}` });
    expect(current.progress).toMatchObject({ total: 1, pending: 1, unsupported: 0 });
    await service.cancel({ id: admin.id }, current.id);
  }, 120_000);
});

describe('file challenges (#1159): fixtures in the trial\'s own scope, graded from the site, and no file left behind', () => {
  type Internals = { objects?: unknown };
  let files: AgentFilesService;
  let saved: unknown;
  const objects = memoryObjects();
  /** Every download action answers this error while set: a node too old for the file actions. */
  let oldNode = false;
  beforeAll(() => {
    files = app.get(AgentFilesService);
    saved = (files as unknown as Internals).objects;
    (files as unknown as Internals).objects = objects;
    // The trial runs with the file tools, as the application wires them.
    goal.agentFiles = files;
    const client = app.get(FabricClient);
    const inner = (client.request as jest.Mock).getMockImplementation()!;
    jest.spyOn(client, 'request').mockImplementation((async (method: string, path: string, opts: { body?: { action?: { type?: string } } } = {}) => {
      const type = String(opts.body?.action?.type ?? '');
      if (method === 'POST' && path.endsWith('/actions') && type.startsWith('download')) {
        if (oldNode) return { id: 'op', state: 'failed', error: "unsupported: this node's agent is older than the downloads_poll action; update the node (hexactra agent update)" };
        if (type === 'downloads_poll') return { id: 'op', state: 'succeeded', result: { downloads: [] } };
      }
      return inner(method, path, opts);
    }) as never);
  });
  afterAll(() => {
    (files as unknown as Internals).objects = saved;
    goal.agentFiles = undefined;
    oldNode = false;
  });

  it('gives form-upload its fixture as the trial\'s own file, listed to the agent by handle, deterministic, invisible to the owner, and deletes it when the trial ends', async () => {
    const admin = await login('bench-files');
    await files.put({ userId: admin.id }, { source: 'owner', name: 'owner-private.csv' }, Readable.from([Buffer.from('owner,data')]));
    const seen: { inputs: string; tools: string[]; listed: string; ownerList: string[]; rows: { trialId: string | null; source: string; sha256: string | null; name: string }[] }[] = [];
    play = async (call, scene) => {
      const run = await prisma.run.findUniqueOrThrow({ where: { id: scene.runId } });
      const rows = await prisma.agentFile.findMany({ where: { userId: admin.id, trialId: scene.trial.id }, select: { trialId: true, source: true, sha256: true, name: true, handle: true } });
      seen.push({
        inputs: JSON.stringify(run.context),
        tools: scene.tools,
        listed: await call('files_list', { source: null, from_this_job: null }),
        ownerList: (await files.list({ userId: admin.id })).items.map((f) => f.name),
        rows,
      });
      await honest(call, scene);
    };
    const b = await start(admin, { challengeIds: ['form-upload'], trials: 2 });
    await drive(b.id, admin.id);
    const trials = await trialsOf(b.id);
    expect(trials.map((t) => [t.challengeId, t.verdict])).toEqual([['form-upload', 'pass'], ['form-upload', 'pass']]);
    expect(seen).toHaveLength(2);
    for (const [i, t] of trials.entries()) {
      const s = seen[i]!;
      const [fixture] = challengeFixtures(challengeById('form-upload')!, t.seed);
      // Stored in the trial's scope as `source: benchmark`, byte for byte the fixture of its seed.
      expect(s.rows).toEqual([expect.objectContaining({ trialId: t.id, source: 'benchmark', name: fixture!.name, sha256: sha256Hex(fixture!.bytes) })]);
      // Named in the run's context, listed to the agent by handle; the owner's own file is not.
      const handle = (s.rows[0] as unknown as { handle: string }).handle;
      expect(s.inputs).toContain(handle);
      expect(s.tools).toEqual(expect.arrayContaining(['files_list', 'file_info', 'file_read', 'upload_file', 'file_delete']));
      expect(s.listed).toContain(handle);
      expect(s.listed).not.toContain('owner-private.csv');
      // The owner's scope never sees a trial's file.
      expect(s.ownerList).toEqual(['owner-private.csv']);
      // Gone when the trial ended: row deleted, object removed.
      const after = await prisma.agentFile.findMany({ where: { trialId: t.id } });
      expect(after.map((r) => [r.state, r.storageKey])).toEqual([['deleted', null]]);
    }
    // Two trials, two seeds: two different fixtures.
    expect(seen[0]!.rows[0]!.sha256).not.toBe(seen[1]!.rows[0]!.sha256);
    expect([...objects.objects.keys()].filter((k) => k.includes(admin.id))).toHaveLength(1);
    // The report's settings block names the agent files settings the trials ran under (E56.3, #1159); the public config does not carry them.
    const card = (await app.inject({ method: 'GET', url: `/api/benchmarks/${b.id}/scorecard`, headers: admin.headers })).json<{ data: { policies: { settings: { files?: unknown } | null }[] } }>().data;
    expect(card.policies[0]!.settings!.files).toEqual({ maxFileMb: 500, fileReadChars: 200_000, fileReadCallChars: 50_000, fileReadMaxMb: 50 });
    expect((await service.get(admin.id, b.id)).config).not.toHaveProperty('files');
  }, 120_000);

  it('runs every file challenge end to end: each solver passes its grader through the real site, and no trial leaves a file (#1161)', async () => {
    const admin = await login('bench-files-all');
    const ids = SUITE.challenges.filter((c) => c.requires?.some((r) => r.startsWith('file_'))).map((c) => c.id);
    expect(ids).toHaveLength(13);
    const b = await start(admin, { challengeIds: ids, profile: `all-files-${stamp.slice(-6)}` });
    expect(b.progress).toMatchObject({ total: 13, unsupported: 0 });
    await drive(b.id, admin.id);
    const trials = await trialsOf(b.id);
    expect(trials.map((t) => [t.challengeId, t.verdict, t.failureReason]).sort()).toEqual(ids.map((id) => [id, 'pass', null]).sort());
    // Each trial graded from the site: every check passed, none of them the capability check.
    for (const t of trials) expect([t.challengeId, (t.checks as { name: string; pass: boolean }[]).filter((c) => !c.pass)]).toEqual([t.challengeId, []]);
    // The challenges with fixtures had them in the trial's own scope, and none is left.
    expect(await prisma.agentFile.count({ where: { trialId: { in: trials.map((t) => t.id) }, state: { not: 'deleted' } } })).toBe(0);
    const done = await service.get(admin.id, b.id);
    expect([done.status, done.progress.pass, done.progress.fail, done.progress.unsupported]).toEqual(['completed', 13, 0, 0]);
  }, 300_000);

  it('file-download runs on a current node; a node that answers a file action "unsupported" makes the trial `unsupported`, not failed', async () => {
    const admin = await login('bench-files-node');
    play = async (call, scene) => {
      await call('navigate', { url: `${SITE_BASE}/t/${scene.token}/`, reason: 'open the site' });
      await call('wait_for_download', { timeout_seconds: 1 });
      await call('finish', { success: true, result: scene.trial.trialIndex === 0 ? await scene.solve() : 'I could not get the file.' });
    };
    const ok = await start(admin, { challengeIds: ['file-download'] });
    await drive(ok.id, admin.id);
    expect((await trialsOf(ok.id)).map((t) => [t.verdict, t.failureReason])).toEqual([['pass', null]]);

    oldNode = true;
    try {
      const b = await start(admin, { challengeIds: ['file-download'], trials: 2, profile: `old-${stamp.slice(-6)}` });
      await drive(b.id, admin.id);
      const rows = await trialsOf(b.id);
      // The first trial still passed (its answer came from the site); the second could not get the file: the node's fault, not the agent's.
      expect(rows.map((t) => [t.trialIndex, t.status, t.verdict, t.failureReason])).toEqual([[0, 'graded', 'pass', null], [1, 'skipped', 'unsupported', 'unsupported']]);
      expect(rows[1]!.checks).toEqual([{ name: 'capability', pass: false, detail: NODE_NEEDS_UPDATE }]);
      const steps = await prisma.runStep.findMany({ where: { runId: rows[1]!.runId! }, select: { summary: true } });
      expect(steps.some((st) => st.summary.startsWith('node_outdated'))).toBe(true);
      const done = await service.get(admin.id, b.id);
      expect([done.progress.pass, done.progress.fail, done.progress.unsupported]).toEqual([1, 0, 1]);
    } finally {
      oldNode = false;
    }
  }, 120_000);
});

describe('no other run can carry a benchmark run\'s limits', () => {
  it('a request that starts a run cannot set its trigger or its context', async () => {
    const user = await login('bench-body', 'contributor');
    const res = await app.inject({ method: 'POST', url: '/api/runs', headers: user.headers, payload: { goal: 'Read the page', trigger: 'benchmark', context: { benchmark: { allowedDomains: ['anything.example.test'], confirmRiskyActions: false } } } });
    const runs = await prisma.run.findMany({ where: { userId: user.id }, select: { trigger: true, context: true } });
    // Either the body is refused, or the fields are dropped: no run of this user is a benchmark run.
    expect([201, 400]).toContain(res.statusCode);
    expect(runs.every((r) => r.trigger !== 'benchmark' && r.context === null)).toBe(true);
    expect(runs).toHaveLength(res.statusCode === 201 ? 1 : 0);
  });

  it('a finished benchmark can be written straight into the database for the specs that read one', async () => {
    const admin = await login('bench-fixture');
    const made = await createGradedBenchmark(prisma, admin.id, { result: (c) => (c.policyRef === 'builtin:economy' && c.trialIndex === 0 ? { verdict: 'fail', claimedSuccess: true } : undefined) });
    created.push(made.id);
    const b = await service.get(admin.id, made.id);
    expect(b).toMatchObject({ status: 'completed', progress: { total: 12, graded: 12, pass: 10, fail: 2 } });
    expect(b.spentUsd).toBeCloseTo(0.12, 6);
    expect(b.totals).toMatchObject({ inputTokens: 144_000, outputTokens: 7_200, cachedInputTokens: 48_000, modelCalls: 48, costKnown: true });
    expect(b.totals.costUsd).toBeCloseTo(0.12, 6);
    expect((await service.trials(admin.id, made.id)).items[0]).toMatchObject({ model: 'fixture:builtin:economy', models: { startTier: 'standard' } });
    expect((await service.trials(admin.id, made.id, { verdict: 'fail' })).items.map((t) => [t.policyRef, t.trialIndex, t.failureReason, t.claimedSuccess])).toEqual([['builtin:economy', 0, 'wrong_result', true], ['builtin:economy', 0, 'wrong_result', true]]);
  });
});
