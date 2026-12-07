// E62.12 (#1407) against a real database: comparing the two agent modes on the owner's own task.
//  - Paired (Compare now, `POST /api/tasks/{id}/decision-model/compare`): refused without the task's Safe to run twice; two runs back to back,
//    the second created only once the first ended (never overlapping), with the same values, profile and node; the order alternating;
//    a run never started twice (a double request, concurrent end hooks); Stop on the first means the second never starts, Stop on the pair
//    stops the second.
//  - The second run of a pair asks the owner before every commit-class step, and no saved approval is consulted (a payment click with a
//    matching saved approval; a send with a switched-on account and a saved connection approval). The first run goes ahead as before.
//  - Alternate (a task whose policy is in Compare mode, E62.16): each run takes the other mode, A, B, A, B, a scheduled run included; two runs starting at once never
//    take the same turn; `compare` never reaches a snapshot.
//  - The Standard arm of a comparison: its snapshot and run row are byte-identical to a Standard run's (no `decisionModel` field).
import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';

import { ApprovalRulesService } from '../src/approvals/approval-rules.service';
import { ComparisonService } from '../src/decision-model/comparison.service';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { RunAgentModeService } from '../src/decision-model/run-agent-mode.service';
import type { FabricClient } from '../src/fabric/fabric.client';
import { createApp } from '../src/main';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { TasksService } from '../src/tasks/tasks.service';
import { connectionKit, fakeFabric as connectionFabric, scriptedModel, type Call as KitCall, type Kit } from './support/connection-run-kit';

let app: NestFastifyApplication;
let prisma: PrismaService;
let runner: GoalRunnerService;
let comparisons: ComparisonService;
let modes: RunAgentModeService;
let kit: Kit;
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
  runner = app.get(GoalRunnerService, { strict: false });
  comparisons = app.get(ComparisonService, { strict: false });
  modes = app.get(RunAgentModeService, { strict: false });
  // The backend has a key (the organisation's, as the AI settings would say): never a real one, never read.
  app.get(DecisionKeyStatusService, { strict: false }).source = { sourceForSystem: async () => 'org' } as never;
  kit = connectionKit(app);
});
afterAll(async () => {
  if (app) await adminSwitch(false);
  await kit?.cleanup();
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `cmp-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
type Res<T> = { statusCode: number; data: T; code?: string; body: string };
async function call<T = Record<string, unknown>>(s: Session, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown): Promise<Res<T>> {
  const res = await app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${s.token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const body = res.body ? res.json<{ data?: T; code?: string; error?: { code?: string } }>() : undefined;
  return { statusCode: res.statusCode, data: body?.data as T, code: body?.code ?? body?.error?.code, body: res.body };
}

let admin: Session;
async function adminSwitch(enabled: boolean) {
  admin ??= await login('admin', 'admin');
  expect((await call(admin, 'PUT', '/admin/decision-model', { enabled })).statusCode).toBe(200);
}
async function owner(name: string): Promise<Session> {
  const s = await login(name);
  expect((await call(s, 'PUT', '/me/decision-model', { enabled: true, defaultMode: 'standard' })).statusCode).toBe(200);
  return s;
}
const HOST = '00000000-0000-4000-8000-0000000000a1';
async function balancedMode(s: Session, agentMode: string) {
  expect((await call(s, 'PUT', '/agent-policies/builtin:balanced/decision-model', { agentMode })).statusCode).toBe(200);
}
async function task(s: Session, name: string, opts: { safe?: boolean; mode?: string } = {}) {
  const t = await prisma.forUser({ userId: s.userId }).task.create({
    data: {
      userId: s.userId,
      name: `${name} ${stamp}`,
      goal: 'Download the latest bill of {{Account}}',
      parameters: [{ key: 'account', label: 'Account', type: 'text', required: true }] as never,
      allowedDomains: ['bills.example.test'],
      confirmRiskyActions: true,
      profile: 'work',
      hostId: HOST,
      hostFallback: true,
    },
  });
  if (opts.safe !== undefined) expect((await call(s, 'PUT', `/tasks/${t.id}/decision-model`, { safeToRunTwice: opts.safe })).statusCode).toBe(200);
  // E62.16: the mode is the setting of the policy the task's runs use (here the default, Balanced), not the task's.
  if (opts.mode) await balancedMode(s, opts.mode);
  return t;
}
type View = { id: string; kind: string; order: string; status: string; stopReason: string | null; first: { runId: string | null; mode: string; status: string | null }; second: { runId: string | null; mode: string; status: string | null } };
const compare = (s: Session, taskId: string, inputs: Record<string, string> = { account: 'Utilities 42' }) => call<View>(s, 'POST', `/tasks/${taskId}/decision-model/compare`, { inputs });
const db = (s: Session) => prisma.forUser({ userId: s.userId });
const runsOf = (s: Session, taskId: string) => db(s).run.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } });
/** The run's snapshot, taken as its first advance takes it. */
async function snapshotOf(s: Session, runId: string): Promise<RunPolicySnapshot> {
  const run = await db(s).run.findFirstOrThrow({ where: { id: runId } });
  return runner.policySnapshot(db(s), { ...run, task: { policyRef: null } } as never, { log: [], chunks: 0 } as never, null);
}
/** The run ends as a job would end it (`TasksService.transition`, which fires the end hooks). */
async function finish(s: Session, runId: string, to: 'succeeded' | 'failed' = 'succeeded') {
  const tasks = app.get(TasksService);
  await tasks.transition(s.userId, runId, 'running');
  await tasks.transition(s.userId, runId, to, to === 'succeeded' ? { result: 'Done.' } : { error: 'It failed.' });
}

beforeAll(async () => adminSwitch(true));

describe('paired: Compare now', () => {
  it('is refused without Safe to run twice, and while the decision model is off for the caller; nothing is written', async () => {
    const s = await owner('refused');
    const t = await task(s, 'Refused');
    const r = await compare(s, t.id);
    expect(r).toMatchObject({ statusCode: 409, code: 'COMPARE_NOT_SAFE' });
    expect(await db(s).run.count({ where: { taskId: t.id } })).toBe(0);
    expect(await db(s).dmComparison.count({ where: { taskId: t.id } })).toBe(0);

    expect((await call(s, 'PUT', `/tasks/${t.id}/decision-model`, { safeToRunTwice: true })).statusCode).toBe(200);
    expect((await call(s, 'PUT', '/me/decision-model', { enabled: false })).statusCode).toBe(200);
    expect(await compare(s, t.id)).toMatchObject({ statusCode: 400, code: 'AGENT_MODE_UNAVAILABLE' });
    expect(await db(s).run.count({ where: { taskId: t.id } })).toBe(0);
    expect(await db(s).dmComparison.count({ where: { taskId: t.id } })).toBe(0);

    // Another user's task is a 404, like a missing one.
    const other = await owner('refused-other');
    expect((await compare(other, t.id)).statusCode).toBe(404);
  });

  it('runs back to back, never overlapping: the second is created only once the first ended, with the same values, profile and node', async () => {
    const s = await owner('pair');
    const t = await task(s, 'Pair', { safe: true });
    const r = await compare(s, t.id);
    expect(r.statusCode).toBe(201);
    const v = r.data;
    expect(v).toMatchObject({ kind: 'paired', order: 'standard_first', status: 'first_running', stopReason: null, first: { mode: 'standard', status: 'queued' }, second: { mode: 'decision_model', status: null } });
    expect(v.second.runId).toEqual(expect.any(String));
    // Only the first run exists: the second is queued, not created.
    let runs = await runsOf(s, t.id);
    expect(runs.map((x) => x.id)).toEqual([v.first.runId]);
    const first = runs[0]!;
    expect(first).toMatchObject({ profile: 'work', hostId: HOST, hostFallback: true, trigger: 'manual' });
    expect(await db(s).dmRun.findFirst({ where: { runId: first.id }, select: { agentMode: true, source: true, comparisonId: true } })).toEqual({ agentMode: 'standard', source: 'run', comparisonId: v.id });

    // The first run is still live: an end hook for it starts nothing.
    await app.get(TasksService).transition(s.userId, first.id, 'running');
    await comparisons.onRunEnd(s.userId, first.id);
    expect(await db(s).run.count({ where: { taskId: t.id } })).toBe(1);

    await app.get(TasksService).transition(s.userId, first.id, 'succeeded', { result: 'Done.' });
    runs = await runsOf(s, t.id);
    expect(runs.map((x) => x.id)).toEqual([v.first.runId, v.second.runId]);
    const second = runs[1]!;
    // Never overlapping: the second was created after the first had ended.
    const firstEnded = (await db(s).run.findFirstOrThrow({ where: { id: first.id } })).finishedAt!;
    expect(second.createdAt.getTime()).toBeGreaterThanOrEqual(firstEnded.getTime());
    // Same values, same profile, same node (the first run never opened a session, so its own choice; no fallback to another machine).
    expect(second).toMatchObject({ status: 'queued', profile: 'work', hostId: HOST, hostFallback: false, trigger: 'manual', goal: first.goal });
    expect((second.inputs as { values: Record<string, { value: string }> }).values.account!.value).toBe('Utilities 42');
    expect(await db(s).dmRun.findFirst({ where: { runId: second.id }, select: { agentMode: true, source: true, comparisonId: true } })).toEqual({ agentMode: 'decision_model', source: 'run', comparisonId: v.id });
    expect((await call<View>(s, 'GET', `/decision-model/comparisons/${v.id}`)).data).toMatchObject({ status: 'second_running', first: { status: 'succeeded' }, second: { runId: second.id, status: 'queued' } });

    // Only the second asks before every commit; the snapshot carries the concrete mode, the comparison and the arm.
    expect(await modes.asksEveryCommit(s.userId, first.id)).toBe(false);
    expect(await modes.asksEveryCommit(s.userId, second.id)).toBe(true);
    const firstSnap = await snapshotOf(s, first.id);
    expect('decisionModel' in firstSnap).toBe(false);
    expect((await snapshotOf(s, second.id)).decisionModel).toEqual({ mode: 'decision_model', source: 'run', live: ['d1', 'd2', 'd3', 'judge'], comparisonId: v.id, arm: 'second' });

    await finish(s, second.id);
    expect((await call<View>(s, 'GET', `/decision-model/comparisons/${v.id}`)).data).toMatchObject({ status: 'done', stopReason: null, second: { status: 'succeeded' } });
    // Both are ordinary runs: each has its own run page.
    for (const id of [first.id, second.id]) expect((await call(s, 'GET', `/runs/${id}`)).statusCode).toBe(200);

    // The order alternates between comparisons.
    const again = await compare(s, t.id);
    expect(again.data).toMatchObject({ order: 'decision_model_first', first: { mode: 'decision_model' }, second: { mode: 'standard' } });
    expect((await snapshotOf(s, again.data.first.runId!)).decisionModel).toEqual({ mode: 'decision_model', source: 'run', live: ['d1', 'd2', 'd3', 'judge'], comparisonId: again.data.id, arm: 'first' });
    expect(await modes.asksEveryCommit(s.userId, again.data.first.runId!)).toBe(false);
    const list = await call<{ items: View[] }>(s, 'GET', `/tasks/${t.id}/decision-model/comparisons`);
    expect(list.data.items.map((x) => x.id)).toEqual([again.data.id, v.id]);
  });

  it("Stop on the first run: the second never starts", async () => {
    const s = await owner('stop-first');
    const t = await task(s, 'Stop first', { safe: true });
    const v = (await compare(s, t.id)).data;
    expect((await call(s, 'POST', `/runs/${v.first.runId}/cancel`)).statusCode).toBe(200);
    expect((await call<View>(s, 'GET', `/decision-model/comparisons/${v.id}`)).data).toMatchObject({ status: 'stopped', stopReason: 'owner_stopped', first: { status: 'cancelled' }, second: { status: null } });
    await comparisons.onRunEnd(s.userId, v.first.runId!);
    expect(await db(s).run.findFirst({ where: { id: v.second.runId! } })).toBeNull();
    expect(await db(s).run.count({ where: { taskId: t.id } })).toBe(1);
  });

  it('Stop on the pair while the second runs cancels it; Stop on the pair while the first runs means no second', async () => {
    const s = await owner('stop-pair');
    const t = await task(s, 'Stop pair', { safe: true });
    const v = (await compare(s, t.id)).data;
    await finish(s, v.first.runId!);
    const stopped = await call<View>(s, 'POST', `/decision-model/comparisons/${v.id}/stop`);
    expect(stopped.statusCode).toBe(200);
    expect(stopped.data).toMatchObject({ status: 'stopped', stopReason: 'owner_stopped', second: { status: 'cancelled' } });

    const w = (await compare(s, t.id)).data;
    expect((await call<View>(s, 'POST', `/decision-model/comparisons/${w.id}/stop`)).data).toMatchObject({ status: 'stopped', first: { status: 'cancelled' }, second: { status: null } });
    await comparisons.onRunEnd(s.userId, w.first.runId!);
    expect(await db(s).run.findFirst({ where: { id: w.second.runId! } })).toBeNull();
  });

  it('a first run that ended with a step of unknown outcome does not start the second', async () => {
    const s = await owner('unknown');
    const t = await task(s, 'Unknown', { safe: true });
    const v = (await compare(s, t.id)).data;
    await prisma.runStep.create({ data: { runId: v.first.runId!, seq: 1, kind: 'action', action: 'click', phase: 'unknown', ok: false, summary: 'may have happened', durationMs: 0 } });
    await finish(s, v.first.runId!, 'failed');
    expect((await call<View>(s, 'GET', `/decision-model/comparisons/${v.id}`)).data).toMatchObject({ status: 'stopped', stopReason: 'unknown_outcome', second: { status: null } });
  });

  it('a run is never started twice: a double Compare now makes one pair, and concurrent end hooks start the second once', async () => {
    const s = await owner('double');
    const t = await task(s, 'Double', { safe: true });
    const both = await Promise.all([compare(s, t.id), compare(s, t.id), compare(s, t.id)]);
    expect(both.map((x) => x.statusCode).sort()).toEqual([201, 409, 409]);
    expect(both.filter((x) => x.statusCode === 409).every((x) => x.code === 'COMPARISON_LIVE')).toBe(true);
    expect(await db(s).dmComparison.count({ where: { taskId: t.id } })).toBe(1);
    expect(await db(s).run.count({ where: { taskId: t.id } })).toBe(1);

    const v = both.find((x) => x.statusCode === 201)!.data;
    // The first ends without the hook (as after a crash), then three hooks race.
    await db(s).run.update({ where: { id: v.first.runId! }, data: { status: 'succeeded', finishedAt: new Date() } });
    await Promise.all([comparisons.onRunEnd(s.userId, v.first.runId!), comparisons.onRunEnd(s.userId, v.first.runId!), comparisons.onRunEnd(s.userId, v.first.runId!)]);
    expect((await runsOf(s, t.id)).map((x) => x.id)).toEqual([v.first.runId, v.second.runId]);
    expect(await db(s).dmRun.count({ where: { comparisonId: v.id } })).toBe(2);
  });

  it('a pair whose first run ended without the hook (a restart) is settled when read', async () => {
    const s = await owner('settle');
    const t = await task(s, 'Settle', { safe: true });
    const v = (await compare(s, t.id)).data;
    await db(s).run.update({ where: { id: v.first.runId! }, data: { status: 'succeeded', finishedAt: new Date() } });
    expect((await call<View>(s, 'GET', `/decision-model/comparisons/${v.id}`)).data).toMatchObject({ status: 'second_running', second: { status: 'queued' } });
  });
});

describe('alternate: a task whose policy is in Compare mode', () => {
  it('each run takes the other mode, a scheduled run included; compare never reaches a snapshot; a retried start keeps its arm', async () => {
    const s = await owner('alt');
    const t = await task(s, 'Alternate', { mode: 'compare' });
    const modesSeen: (string | undefined)[] = [];
    const ids: string[] = [];
    for (const trigger of ['manual', 'schedule', 'manual', 'schedule'] as const) {
      const run = await db(s).run.create({ data: { userId: s.userId, taskId: t.id, trigger, goal: t.goal } });
      ids.push(run.id);
      const snap = await snapshotOf(s, run.id);
      modesSeen.push(snap.decisionModel?.mode ?? 'standard');
      expect(snap.decisionModel?.mode).not.toBe('compare');
    }
    expect(modesSeen).toEqual(['standard', 'decision_model', 'standard', 'decision_model']);
    const rows = await db(s).dmComparison.findMany({ where: { taskId: t.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((c) => ({ kind: c.kind, status: c.status, first: c.firstRunId, second: c.secondRunId }))).toEqual([
      { kind: 'alternate', status: 'done', first: ids[0], second: ids[1] },
      { kind: 'alternate', status: 'done', first: ids[2], second: ids[3] },
    ]);
    expect((await snapshotOf(s, ids[1]!)).decisionModel).toEqual({ mode: 'decision_model', source: 'policy', live: ['d1', 'd2', 'd3', 'judge'], comparisonId: rows[0]!.id, arm: 'second' });
    expect(await db(s).dmRun.findFirst({ where: { runId: ids[0]! }, select: { agentMode: true, source: true, comparisonId: true } })).toEqual({ agentMode: 'standard', source: 'policy', comparisonId: rows[0]!.id });
    // An alternate run is not the second of a pair: it asks as an ordinary run.
    expect(await modes.asksEveryCommit(s.userId, ids[1]!)).toBe(false);
    // A retried first advance (the snapshot not yet written) keeps the run's arm: resolved again, the same mode and comparison.
    const again = await modes.forRunStart({ id: ids[1]!, userId: s.userId, taskId: t.id }, null, 'builtin:balanced');
    expect(again).toMatchObject({ mode: 'decision_model', comparison: { id: rows[0]!.id, arm: 'second', kind: 'alternate' } });
    expect(await db(s).dmComparison.count({ where: { taskId: t.id } })).toBe(2);
  });

  it('two runs starting at once never take the same turn', async () => {
    const s = await owner('alt-race');
    const t = await task(s, 'Alternate race', { mode: 'compare' });
    const a = await db(s).run.create({ data: { userId: s.userId, taskId: t.id, goal: t.goal } });
    const b = await db(s).run.create({ data: { userId: s.userId, taskId: t.id, goal: t.goal } });
    const [x, y] = await Promise.all([modes.forRunStart({ id: a.id, userId: s.userId, taskId: t.id }, null, 'builtin:balanced'), modes.forRunStart({ id: b.id, userId: s.userId, taskId: t.id }, null, 'builtin:balanced')]);
    expect([x.mode, y.mode].sort()).toEqual(['decision_model', 'standard']);
    expect(x.comparison!.id).toBe(y.comparison!.id);
    expect([x.comparison!.arm, y.comparison!.arm].sort()).toEqual(['first', 'second']);
  });

  it('a run with no task cannot alternate: compare runs Standard, as an override or from its policy', async () => {
    const s = await owner('alt-none');
    const r = await call<{ id: string }>(s, 'POST', '/runs', { goal: 'Look at the weather', agentMode: 'compare' });
    expect(r.statusCode).toBe(201);
    const snap = await snapshotOf(s, r.data.id);
    expect('decisionModel' in snap).toBe(false);
    expect(await db(s).dmRun.findFirst({ where: { runId: r.data.id }, select: { agentMode: true, comparisonId: true } })).toEqual({ agentMode: 'standard', comparisonId: null });
    await balancedMode(s, 'compare');
    const p = await call<{ id: string }>(s, 'POST', '/runs', { goal: 'Look at the weather' });
    expect('decisionModel' in (await snapshotOf(s, p.data.id))).toBe(false);
    expect(await db(s).dmRun.findFirst({ where: { runId: p.data.id }, select: { agentMode: true, source: true, comparisonId: true } })).toEqual({ agentMode: 'standard', source: 'policy', comparisonId: null });
  });
});

describe('the Standard arm is byte-identical to a Standard run', () => {
  it('its snapshot has no decisionModel and equals a Standard run of the same task; its run row is the same', async () => {
    const s = await owner('identical');
    const t = await task(s, 'Identical', { safe: true });
    const columns = { policyRef: true, policySource: true, policyVersion: true, currentTier: true, recordVideo: true, profile: true, hostId: true, hostFallback: true, appLimits: true, context: true, trigger: true, goal: true, inputs: true, origin: true, clientId: true, clientName: true, grantId: true } as const;
    // A Standard run of the task, started as always.
    const plain = await call<{ id: string }>(s, 'POST', `/tasks/${t.id}/runs`, { inputs: { account: 'Utilities 42' } });
    expect(plain.statusCode).toBe(201);
    const base = await snapshotOf(s, plain.data.id);
    // The alternate Standard arm (the task's policy in Compare mode) and the paired Standard arm.
    await balancedMode(s, 'compare');
    const alt = await call<{ id: string }>(s, 'POST', `/tasks/${t.id}/runs`, { inputs: { account: 'Utilities 42' } });
    const pair = (await compare(s, t.id)).data;
    expect(pair.first.mode).toBe('standard');
    const strip = (x: RunPolicySnapshot) => {
      const { takenAt: _t, ...rest } = x;
      return rest;
    };
    expect('decisionModel' in base).toBe(false);
    const baseRow = await db(s).run.findFirstOrThrow({ where: { id: plain.data.id }, select: columns });
    for (const id of [alt.data.id, pair.first.runId!]) {
      const snap = await snapshotOf(s, id);
      expect('decisionModel' in snap).toBe(false);
      expect(JSON.stringify(strip(snap))).toBe(JSON.stringify(strip(base)));
      expect(await db(s).run.findFirstOrThrow({ where: { id }, select: columns })).toEqual(baseRow);
    }
    // The arm is recorded in dm_runs and dm_comparisons only.
    expect((await db(s).dmRun.findFirstOrThrow({ where: { runId: alt.data.id } })).comparisonId).toEqual(expect.any(String));
    expect((await db(s).dmRun.findFirstOrThrow({ where: { runId: pair.first.runId! } })).comparisonId).toBe(pair.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The second run of a pair asks before every commit-class step (a scripted model, an in-memory fabric, the real gates and approvals).

/** An in-memory fabric: one page, the click targets it describes, and handoffs. */
function payFabric(url: string) {
  const actions: Record<string, unknown>[] = [];
  const handoffs = new Map<string, { id: string; status: string }>();
  const targets = new Map<string, Record<string, unknown> | null>([['#pay', { tag: 'button', label: 'Pay' }]]);
  const request = jest.fn(async (method: string, path: string, opts: { body?: Record<string, unknown> } = {}) => {
    if (method === 'POST' && path === '/v1/sessions') return { id: '00000000-0000-4000-8000-00000000000b' };
    if (method === 'DELETE' && path.startsWith('/v1/sessions/')) return undefined;
    if (method === 'POST' && path.endsWith('/actions')) {
      const action = opts.body!.action as Record<string, unknown>;
      if (action.type === 'evaluate' && /^\/\* hexactra:(page-digest|page-busy|stay-signed-in) \*\//.test(String(action.script))) return { id: 'op', state: 'succeeded', result: { type: 'object', value: null } };
      if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:describe-target */')) {
        const where = JSON.parse(/const where = (.*);/.exec(String(action.script))![1]!) as { selector?: string };
        return { id: 'op', state: 'succeeded', result: { type: 'object', value: targets.get(where.selector ?? '') ?? null } };
      }
      actions.push(action);
      if (action.type === 'tabs') return { id: 'op', state: 'succeeded', result: { tabs: [{ id: 1, active: true, url, title: 'Review' }] } };
      return { id: 'op', state: 'succeeded', result: {} };
    }
    if (method === 'POST' && path.endsWith('/handoffs')) {
      const id = randomUUID();
      handoffs.set(id, { id, status: 'pending' });
      return { handoff: { id } };
    }
    if (method === 'GET' && path.startsWith('/v1/handoffs/')) return handoffs.get(path.split('/')[3]!);
    throw new Error(`unexpected ${method} ${path}`);
  });
  return { client: { request, config: async () => ({ url: 'http://f', token: 't' }) } as unknown as FabricClient, actions };
}

type Call = [name: string, args: Record<string, unknown>];
function scriptedAi(scripts: Call[][]) {
  const outputs: string[] = [];
  const runTools = jest.fn(async (req: { tools: { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> }[]; onStep?: (s: unknown) => void }) => {
    const script = scripts.shift() ?? [];
    let step = 0;
    for (const [name, args] of script) {
      const t = req.tools.find((x) => x.tool.name === name)!;
      outputs.push(String(await t.execute(args, { userId: 'u' })));
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, outputs };
}

/** A comparison row that makes `runId` the given arm of a pair (as Compare now writes it, ids fixed up front). */
async function armOf(userId: string, taskId: string, runId: string, arm: 'first' | 'second') {
  return prisma.forUser({ userId }).dmComparison.create({
    data: { userId, taskId, kind: 'paired', order: 'standard_first', status: arm === 'first' ? 'first_running' : 'second_running', firstRunId: arm === 'first' ? runId : randomUUID(), secondRunId: arm === 'second' ? runId : randomUUID() },
  });
}

describe('the second run of a pair asks before every commit-class step', () => {
  const SITE = 'https://secure.pay.example.com/review';
  const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedApprovalsUsed: jest.fn() };

  function payRunner(ai: AiService, fabric: ReturnType<typeof payFabric>) {
    const approvals = app.get(ApprovalRulesService);
    const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents(), undefined, undefined, approvals);
    const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
    r.approvals = approvals;
    r.agentModes = modes;
    return r;
  }

  async function payOwner(name: string, confirm: boolean) {
    const s = await login(name);
    const t = await db(s).task.create({ data: { userId: s.userId, name: `Pay ${name} ${stamp}`, goal: 'Pay the bill', confirmRiskyActions: confirm } });
    const rule = await prisma.approvalRule.create({ data: { userId: s.userId, kind: 'gate', host: 'example.com', category: 'payment', matchKey: 'pay', summary: "Press 'Pay' on example.com" } });
    return { s, t, rule };
  }
  const PAY: Call[] = [['click', { selector: '#pay', reason: 'pay' }], ['finish', { success: true, result: 'Paid.' }]];

  it('the first run of a pair pays on the saved approval, without a question (as any run)', async () => {
    const { s, t, rule } = await payOwner('pay-first', true);
    const run = await db(s).run.create({ data: { userId: s.userId, taskId: t.id, goal: 'Pay the bill' } });
    await armOf(s.userId, t.id, run.id, 'first');
    const fabric = payFabric(SITE);
    const { ai, outputs } = scriptedAi([PAY]);
    expect(await payRunner(ai, fabric).advance(run.id, s.userId, null)).toBe('succeeded');
    expect(outputs[0]).not.toMatch(/Refused/);
    expect(fabric.actions.filter((a) => a.type === 'click')).toEqual([{ type: 'click', selector: '#pay' }]);
    expect((await prisma.approvalRule.findUniqueOrThrow({ where: { id: rule.id } })).useCount).toBe(1);
  });

  it('the second run is refused the click and told to ask the owner; the saved approval is not consulted (confirmation on or off)', async () => {
    for (const confirm of [true, false]) {
      const { s, t, rule } = await payOwner(`pay-second-${confirm}`, confirm);
      const run = await db(s).run.create({ data: { userId: s.userId, taskId: t.id, goal: 'Pay the bill' } });
      await armOf(s.userId, t.id, run.id, 'second');
      const match = jest.spyOn(app.get(ApprovalRulesService), 'match');
      const fabric = payFabric(SITE);
      const { ai, outputs } = scriptedAi([[['click', { selector: '#pay', reason: 'pay' }]]]);
      await payRunner(ai, fabric).advance(run.id, s.userId, null);
      expect(outputs[0]).toMatch(/Refused: .* is a payment step\. Call request_human with kind "confirmation"/);
      expect(fabric.actions.filter((a) => a.type === 'click')).toEqual([]);
      expect(match).not.toHaveBeenCalled();
      match.mockRestore();
      expect((await prisma.approvalRule.findUniqueOrThrow({ where: { id: rule.id } })).useCount).toBe(0);
      const step = await prisma.runStep.findFirstOrThrow({ where: { runId: run.id, action: 'click' } });
      expect(step.summary).toMatch(/paused by policy: needs a person's confirmation \(payment/);
    }
  });

  it('a send with a switched-on account asks the owner in the second run (a saved connection approval is not used); the first run sends', async () => {
    const FINISH: KitCall = ['finish', { success: true, result: 'Done.' }];
    const SEND: KitCall = ['mail_send', { connection: 'Work', draft_id: null, to: ['person-b@example.test'], cc: null, bcc: null, subject: 'Hi', body: 'Body', reply_to_message_id: null, attachments: null }];
    for (const arm of ['first', 'second'] as const) {
      const userId = (await login(`send-${arm}`)).userId;
      const conn = await kit.connect(userId, 'Work', ['mail_read', 'mail_send']);
      const t = await kit.prisma.forUser({ userId }).task.create({ data: { userId, name: `Send ${arm} ${stamp}`, goal: 'Send the note', confirmRiskyActions: false } });
      const rule = await kit.prisma.approvalRule.create({ data: { userId, kind: 'connection', host: conn.id, matchKey: 'mail_send', summary: 'Send mail with Work', recipients: ['person-b@example.test'] } });
      const run = await kit.prisma.forUser({ userId }).run.create({ data: { userId, taskId: t.id, goal: t.goal } });
      await armOf(userId, t.id, run.id, arm);
      const model = scriptedModel([[SEND, FINISH]]);
      const r = kit.runner(model, connectionFabric());
      r.agentModes = modes;
      const outcome = await r.advance(run.id, userId, null);
      if (arm === 'first') {
        expect(outcome).toBe('succeeded');
        expect(kit.fake.account(conn.id).sent).toHaveLength(1);
      } else {
        expect(outcome).toBe('waiting_human');
        expect(kit.fake.account(conn.id).sent).toHaveLength(0);
        expect(await kit.prisma.question.findFirstOrThrow({ where: { runId: run.id } })).toMatchObject({ input: 'confirm', status: 'pending' });
      }
      expect(await kit.prisma.approvalRuleUse.count({ where: { ruleId: rule.id } })).toBe(0);
    }
  });
});
