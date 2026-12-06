// E62.13 (#1408) against a real database: the comparison view's numbers are the run rows'.
//  - `GET /api/decision-model/comparisons/{id}/report`: two seeded runs with known counters, steps, decisions, usage, questions and replayed
//    steps; every number equals its row (outcome, time, calls, tokens, cost, the decision model's estimated cost, deciders, hand-backs by
//    reason, stalls, escalations, questions, takeovers), the outputs are equal or different per key with no value returned, and each step
//    of the two timelines names its decider. Another user's comparison is a 404.
//  - `GET /api/tasks/{id}/decision-model/modes`: each measure per mode over the task's finished runs (a run with no record is Standard;
//    benchmark and live runs left out), read by the benchmark's rule: better, worse, same or within noise.
//  - The run dataset: `agent_mode`, `comparison_id` and the decider counts per run when a run has a decision-model record; an owner with
//    none gets the runs table with exactly its earlier columns.
import { PassThrough } from 'node:stream';
import { JSON_EXPORT_WRITER, type ExportContext } from '@marinoscar/platform-api/exports';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Prisma } from '@prisma/client';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { PrismaSystemService } from '../src/prisma/prisma-system.service';
import { RUN_DATASET_EXPORT_SOURCE, runDatasetRequestSchema, type RunDatasetRequest } from '../src/run-insights/run-dataset.source';

let app: NestFastifyApplication;
let prisma: PrismaService;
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
});
afterAll(async () => {
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `cmprep-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
async function get<T>(s: Session, url: string): Promise<{ statusCode: number; data: T; code?: string }> {
  const res = await app.inject({ method: 'GET', url: `/api${url}`, headers: { authorization: `Bearer ${s.token}` } });
  const body = res.json<{ data?: T; code?: string; error?: { code?: string } }>();
  return { statusCode: res.statusCode, data: body.data as T, code: body.code ?? body.error?.code };
}

type Row = Record<string, string | number | boolean | null>;
function ctxFor(userId: string): ExportContext {
  return { exportId: 'test', scope: 'user', subjectId: userId, requestedById: userId, db: app.get(PrismaSystemService).asSystem('export'), datamodel: Prisma.dmmf.datamodel, pageSize: 2, now: new Date(), timeZone: 'UTC' } as ExportContext;
}
async function dataset(userId: string, request: Partial<RunDatasetRequest> = {}): Promise<{ runs: Row[]; columns: string[] }> {
  const out = new PassThrough();
  const parts: Buffer[] = [];
  out.on('data', (c: Buffer) => parts.push(c));
  await JSON_EXPORT_WRITER.write(RUN_DATASET_EXPORT_SOURCE.collect(ctxFor(userId), runDatasetRequestSchema.parse(request)), out, { source: RUN_DATASET_EXPORT_SOURCE.id, exportedAt: new Date(), appSlug: 'hexactra' });
  const tables = (JSON.parse(Buffer.concat(parts).toString('utf8')) as { datasets: Record<string, { rows: Row[]; columns: { key: string }[] }> }).datasets;
  return { runs: tables.runs!.rows, columns: tables.runs!.columns.map((c) => c.key) };
}

const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000);
type StepSeed = { seq: number; kind: string; action?: string | null; args?: Record<string, unknown>; ok?: boolean; summary?: string };
async function steps(runId: string, list: StepSeed[]) {
  await prisma.runStep.createMany({ data: list.map((s) => ({ runId, seq: s.seq, kind: s.kind, action: s.action ?? null, ...(s.args ? { args: s.args as never } : {}), ok: s.ok ?? true, summary: s.summary ?? `${s.kind} ${s.seq}`, createdAt: at(s.seq) })) });
}
async function question(s: Session, runId: string, input: 'takeover' | 'text') {
  await prisma.question.create({ data: { ownerUserId: s.userId, askedBy: 'agent', runId, input, prompt: input === 'takeover' ? 'Please take over' : 'Which account?', expiresAt: new Date(Date.now() + 3_600_000) } });
}

describe('the comparison report', () => {
  let alice: Session;
  let bob: Session;
  let taskId: string;
  let comparisonId: string;
  let runA: string;
  let runB: string;

  beforeAll(async () => {
    alice = await login('alice');
    bob = await login('bob');
    const t = await prisma.task.create({ data: { userId: alice.userId, name: `Bills ${stamp}`, goal: 'Download the bill', outputs: [{ key: 'total', label: 'Total', type: 'text', required: true }, { key: 'due', label: 'Due date', type: 'text', required: true }] as never } });
    taskId = t.id;
    const spec = [
      { key: 'total', label: 'Total', type: 'text', required: true },
      { key: 'due', label: 'Due date', type: 'text', required: true },
    ];
    const a = await prisma.run.create({
      data: {
        userId: alice.userId, taskId, goal: 'Download the bill', status: 'succeeded', stopReason: 'finished', startedAt: at(0), finishedAt: at(120), activeMs: 90_000, modelMs: 40_000, modelCalls: 12,
        inputTokens: 10_000, cachedInputTokens: 2_000, outputTokens: 1_000, costUsd: new Prisma.Decimal('0.120000'), stepCount: 6, escalations: 1,
        outputsSpec: spec as never, outputs: { total: { value: '$42.00', ok: true }, due: { value: '2026-12-01', ok: true } } as never,
      },
    });
    const b = await prisma.run.create({
      data: {
        userId: alice.userId, taskId, goal: 'Download the bill', status: 'failed', stopReason: 'stalled', startedAt: at(200), finishedAt: at(260), activeMs: 60_000, modelMs: 20_000, modelCalls: 7,
        inputTokens: 6_000, cachedInputTokens: 1_000, outputTokens: 600, costUsd: new Prisma.Decimal('0.070000'), costKnown: false, stepCount: 7, escalations: 0,
        outputsSpec: spec as never, outputs: { due: { value: '2026-12-02', ok: true }, total: { value: '$42.00', ok: true } } as never,
        // The replay noted its steps (E62.13): steps 1 and 2 were a procedure's.
        transcript: { log: [], kgraphStepSeqs: [1, 2] } as never,
      },
    });
    runA = a.id;
    runB = b.id;
    const c = await prisma.dmComparison.create({ data: { taskId, userId: alice.userId, kind: 'paired', order: 'standard_first', status: 'done', firstRunId: runA, secondRunId: runB } });
    comparisonId = c.id;
    await prisma.dmRun.createMany({
      data: [
        { runId: runA, userId: alice.userId, agentMode: 'standard', source: 'task', comparisonId },
        { runId: runB, userId: alice.userId, agentMode: 'decision_model', source: 'task', comparisonId },
      ],
    });
    // Run A: five decided steps (all the LLM's), a stall nudged, then escalated, a takeover question, and the end.
    await steps(runA, [
      { seq: 1, kind: 'action', action: 'click' },
      { seq: 2, kind: 'action', action: 'type' },
      { seq: 3, kind: 'note', summary: 'Stalled: the page did not change. Nudged the agent to try another way.', ok: false },
      { seq: 4, kind: 'routing', args: { from: 'fast', to: 'standard', reason: 'the page did not change', kind: 'escalate' } },
      { seq: 5, kind: 'handoff', args: { kind: 'other', input: 'takeover' }, summary: 'asked a person (other): take over' },
      { seq: 6, kind: 'action', action: 'click', summary: 'clicked Pay 4111 1111 1111 1111' },
      { seq: 7, kind: 'finish', action: 'finish' },
      { seq: 8, kind: 'end', summary: 'The run ended: succeeded' },
    ]);
    await question(alice, runA, 'takeover');
    // Run B: a procedure's two steps, the decision model's two, the LLM's three, a stall, and the end.
    await steps(runB, [
      { seq: 1, kind: 'action', action: 'navigate' },
      { seq: 2, kind: 'action', action: 'click' },
      { seq: 3, kind: 'action', action: 'click' },
      { seq: 4, kind: 'action', action: 'scroll' },
      { seq: 5, kind: 'action', action: 'click', ok: false },
      { seq: 6, kind: 'observe', action: 'look' },
      { seq: 7, kind: 'finish', action: 'finish' },
      { seq: 8, kind: 'note', summary: 'Stalled: the same action repeated. Ended the run.', ok: false },
    ]);
    await question(alice, runB, 'text');
    const d = (round: number, seq: number, point: string, acted: boolean, handBack: string | null) => ({ runId: runB, userId: alice.userId, round, seq, point, backend: 'openai', model: 'luna', modelVersion: 'v1', answer: 'm1', p: 0.9, acted, handBack, tool: 'click', latencyMs: 150, live: true });
    await prisma.dmDecision.createMany({
      data: [
        d(1, 3, 'd1', true, null),
        d(1, 3, 'fits', true, null),
        d(2, 4, 'd1', true, null),
        d(3, 5, 'd1', false, 'low_p'),
        d(3, 5, 'fits', false, 'low_p'),
        d(4, 6, 'd1', false, 'orders_disagree'),
        d(5, 7, 'd1', false, 'low_p'),
      ],
    });
    await prisma.dmRunUsage.createMany({
      data: [
        { runId: runB, userId: alice.userId, backend: 'openai', modelVersion: 'gpt-6-luna', calls: 5, failures: 1, inputTokens: 3_000n, estimatedCostUsd: new Prisma.Decimal('0.00030000') },
        { runId: runB, userId: alice.userId, backend: 'openai', modelVersion: 'gpt-6-luna-2', calls: 1, failures: 0, inputTokens: 500n, estimatedCostUsd: new Prisma.Decimal('0.00005000') },
      ],
    });
  });

  it('every number equals its run row', async () => {
    const res = await get<Record<string, any>>(alice, `/decision-model/comparisons/${comparisonId}/report`);
    expect(res.statusCode).toBe(200);
    const r = res.data;
    const rows = await prisma.run.findMany({ where: { id: { in: [runA, runB] } } });
    const row = (id: string) => rows.find((x) => x.id === id)!;
    for (const [side, id] of [['first', runA], ['second', runB]] as const) {
      const s = r[side];
      const run = row(id);
      expect(s).toMatchObject({
        runId: id,
        exists: true,
        status: run.status,
        stopReason: run.stopReason,
        workingMs: run.activeMs,
        modelMs: run.modelMs,
        wallMs: run.finishedAt!.getTime() - run.startedAt!.getTime(),
        modelCalls: run.modelCalls,
        inputTokens: run.inputTokens,
        cachedInputTokens: run.cachedInputTokens,
        outputTokens: run.outputTokens,
        totalTokens: run.inputTokens + run.outputTokens,
        costUsd: Number(run.costUsd),
        costKnown: run.costKnown,
        steps: run.stepCount,
        escalations: run.escalations,
      });
    }
    expect(r.comparison).toMatchObject({ id: comparisonId, kind: 'paired', order: 'standard_first', status: 'done' });
    expect(r.first.mode).toBe('standard');
    expect(r.second.mode).toBe('decision_model');

    // Who decided the steps: a join on dm_decisions (acted) and the replayed step numbers; notes, routing and the end decide nothing.
    expect(r.first.deciders).toEqual({ llm: 5, decision_model: 0, procedure: 0 });
    expect(r.second.deciders).toEqual({ llm: 3, decision_model: 2, procedure: 2 });
    expect(r.second.timeline.map((s: { seq: number; decider: string | null }) => [s.seq, s.decider])).toEqual([
      [1, 'procedure'],
      [2, 'procedure'],
      [3, 'decision_model'],
      [4, 'decision_model'],
      [5, 'llm'],
      [6, 'llm'],
      [7, 'llm'],
      [8, null],
    ]);
    expect(r.first.timeline.find((s: { seq: number }) => s.seq === 4).decider).toBeNull();
    expect(r.first.timelineTruncated).toBe(false);
    // Masked like the trace.
    expect(JSON.stringify(r)).not.toContain('4111 1111 1111 1111');

    // Hand-backs: one per round, by reason.
    expect(r.second.handBacks).toEqual([
      { reason: 'low_p', count: 2 },
      { reason: 'orders_disagree', count: 1 },
    ]);
    expect(r.first.handBacks).toEqual([]);
    // The decision model's cost: dm_run_usage summed, labelled an estimate; the LLM's is the run row's.
    expect(r.second.decisionModel).toEqual({ calls: 6, failures: 1, inputTokens: 3_500, estimatedCostUsd: 0.00035, estimate: true });
    expect(r.first.decisionModel).toEqual({ calls: 0, failures: 0, inputTokens: 0, estimatedCostUsd: 0, estimate: true });
    // Stalls (the harness's own notes and an escalation's routing step), questions and takeovers.
    expect([r.first.stalls, r.second.stalls]).toEqual([2, 1]);
    expect([r.first.questions, r.first.takeovers, r.second.questions, r.second.takeovers]).toEqual([1, 1, 1, 0]);
    expect(r.first.findings.length + r.second.findings.length).toBeGreaterThan(0);
    // Outputs: equal or different per key, never a value.
    expect(r.outputs).toEqual({ declared: true, equal: false, keys: [{ key: 'total', label: 'Total', equal: true }, { key: 'due', label: 'Due date', equal: false }] });
    expect(JSON.stringify(r)).not.toContain('$42.00');
    expect(JSON.stringify(r)).not.toContain('2026-12-02');
  });

  it("another user's comparison is a 404", async () => {
    expect((await get(bob, `/decision-model/comparisons/${comparisonId}/report`)).statusCode).toBe(404);
    expect((await get(bob, `/tasks/${taskId}/decision-model/modes`)).statusCode).toBe(404);
  });

  it('the run dataset adds the agent mode, the comparison and the deciders, only when a run has a record', async () => {
    const withDm = await dataset(alice.userId, { status: 'all' });
    expect(withDm.columns).toEqual(expect.arrayContaining(['agent_mode', 'comparison_id', 'steps_by_llm', 'steps_by_decision_model', 'steps_by_procedure', 'decision_model_cost_usd_estimate']));
    const a = withDm.runs.find((x) => x.run_id === runA)!;
    const b = withDm.runs.find((x) => x.run_id === runB)!;
    expect(a).toMatchObject({ agent_mode: 'standard', comparison_id: comparisonId, steps_by_llm: 5, steps_by_decision_model: 0, steps_by_procedure: 0, decision_model_calls: 0 });
    expect(b).toMatchObject({ agent_mode: 'decision_model', agent_mode_source: 'task', comparison_id: comparisonId, steps_by_llm: 3, steps_by_decision_model: 2, steps_by_procedure: 2, decision_model_calls: 6, decision_model_cost_usd_estimate: 0.00035 });
    // An owner with no decision-model record: the runs table's columns exactly as before.
    await prisma.run.create({ data: { userId: bob.userId, goal: 'g', status: 'succeeded' } });
    const plain = await dataset(bob.userId, { status: 'all' });
    expect(plain.columns).not.toContain('agent_mode');
    expect(plain.columns.at(-1)).toBe('error');
    expect(Object.keys(plain.runs[0]!)).not.toContain('agent_mode');
  });
});

describe("a task's runs per mode", () => {
  let carol: Session;
  let taskId: string;

  beforeAll(async () => {
    carol = await login('carol');
    taskId = (await prisma.task.create({ data: { userId: carol.userId, name: `Modes ${stamp}`, goal: 'Check the balance' } })).id;
    const mk = async (mode: 'standard' | 'decision_model' | null, status: 'succeeded' | 'failed' | 'running', activeMs: number, modelCalls: number, trigger: 'manual' | 'benchmark' = 'manual') => {
      const r = await prisma.run.create({ data: { userId: carol.userId, taskId, goal: 'Check the balance', status, trigger, activeMs, modelCalls, modelMs: 1_000, inputTokens: 100, outputTokens: 10, costUsd: new Prisma.Decimal('0.100000'), stepCount: 4 } });
      if (mode) await prisma.dmRun.create({ data: { runId: r.id, userId: carol.userId, agentMode: mode, source: 'task' } });
      return r.id;
    };
    // Standard: two runs from before the decision model (no record) and one with a record.
    await mk(null, 'succeeded', 100_000, 5);
    await mk(null, 'succeeded', 110_000, 6);
    await mk('standard', 'succeeded', 120_000, 7);
    await mk('decision_model', 'succeeded', 10_000, 6);
    await mk('decision_model', 'failed', 11_000, 7);
    await mk('decision_model', 'failed', 12_000, 8);
    // Left out: a live run and a benchmark trial.
    await mk('decision_model', 'running', 1, 1);
    await mk('decision_model', 'succeeded', 1, 1, 'benchmark');
  });

  it('reads each measure per mode by the benchmark rule', async () => {
    const res = await get<Record<string, any>>(carol, `/tasks/${taskId}/decision-model/modes`);
    expect(res.statusCode).toBe(200);
    const m = res.data;
    expect(m.last).toBe(6);
    expect(m.standard).toMatchObject({ runs: 3, succeeded: 3, successRate: { k: 3, n: 3, value: 1 } });
    expect(m.decisionModel).toMatchObject({ runs: 3, succeeded: 1, successRate: { k: 1, n: 3 } });
    expect(m.standard.measures.workingMs).toEqual({ n: 3, median: 110_000, low: 100_000, high: 120_000 });
    expect(m.decisionModel.measures.workingMs).toEqual({ n: 3, median: 11_000, low: 10_000, high: 12_000 });
    const verdict = (k: string) => m.deltas.find((d: { measure: string }) => d.measure === k);
    // Wilson intervals of 3/3 and 1/3 overlap: within noise, never "worse" on three runs.
    expect(verdict('successRate')).toMatchObject({ verdict: 'within_noise', standard: 1 });
    expect(verdict('workingMs')).toMatchObject({ verdict: 'better', standard: 110_000, decisionModel: 11_000, delta: -99_000 });
    expect(verdict('modelCalls')).toMatchObject({ verdict: 'within_noise', standard: 6, decisionModel: 7 });
    expect(verdict('costUsd')).toMatchObject({ verdict: 'same', delta: 0 });
  });

  it('honours last; a mode with no run reads nothing', async () => {
    const res = await get<Record<string, any>>(carol, `/tasks/${taskId}/decision-model/modes?last=2`);
    expect(res.statusCode).toBe(200);
    expect(res.data.last).toBe(2);
    // The two newest finished runs are decision-model runs: Standard has none, so no measure is read.
    expect([res.data.standard.runs, res.data.decisionModel.runs]).toEqual([0, 2]);
    expect(res.data.deltas.every((d: { verdict: string | null }) => d.verdict === null)).toBe(true);
    expect((await get(carol, `/tasks/${taskId}/decision-model/modes?last=500`)).statusCode).toBe(400);
  });
});
