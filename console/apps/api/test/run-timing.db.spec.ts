// Where a run's time went (E58.27, #1278), through the database: each checkpoint adds its calls and milliseconds per model (`runs.model_time`),
// the run page (`GET /runs/{id}`) and the export file carry `timing`, and the policy editor reads the models' speed (`/agent-policies/model-speed`).
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RunLease } from '../src/runner/lease';
import { saveMemoryRaw } from '../src/runner/host/finish-run';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;

const usage = (byModel: Record<string, { calls: number; ms: number }>) => ({
  modelCalls: Object.values(byModel).reduce((a, b) => a + b.calls, 0),
  inputTokens: 10,
  outputTokens: 5,
  cachedInputTokens: 0,
  costUsd: 0,
  costKnown: true,
  byModel: Object.fromEntries(Object.entries(byModel).map(([k, v]) => [k, { ...v, costUsd: 0 }])),
  modelMs: Object.values(byModel).reduce((a, b) => a + b.ms, 0),
});

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function user(): Promise<{ userId: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `timing-${stamp}-${Math.random()}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}
const deps = () => ({ prisma, log: { warn: jest.fn(), log: jest.fn() } }) as never;

describe('model time per model', () => {
  it('adds each chunk to what earlier chunks wrote, per model, and leaves out an unnamed model', async () => {
    const { userId } = await user();
    const run = await prisma.run.create({ data: { userId, goal: 'g', status: 'running' } });
    const lease = await RunLease.claim(prisma, userId, run.id);
    await saveMemoryRaw(deps(), userId, run.id, { log: [] } as never, usage({ 'openai:fast': { calls: 2, ms: 4_000 }, unknown: { calls: 1, ms: 10 } }) as never, lease);
    await saveMemoryRaw(deps(), userId, run.id, { log: [] } as never, usage({ 'openai:fast': { calls: 1, ms: 2_500 }, 'local:slow': { calls: 3, ms: 51_000 } }) as never, lease);
    const row = await prisma.run.findUniqueOrThrow({ where: { id: run.id }, select: { modelTime: true } });
    expect(row.modelTime).toEqual({ 'openai:fast': { calls: 3, ms: 6_500 }, 'local:slow': { calls: 3, ms: 51_000 } });
  });

  it('writes nothing for a job that lost the run', async () => {
    const { userId } = await user();
    const run = await prisma.run.create({ data: { userId, goal: 'g', status: 'running' } });
    const first = await RunLease.claim(prisma, userId, run.id);
    await RunLease.claim(prisma, userId, run.id);
    await saveMemoryRaw(deps(), userId, run.id, { log: [] } as never, usage({ 'openai:fast': { calls: 1, ms: 9_000 } }) as never, first);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: run.id }, select: { modelTime: true } })).modelTime).toBeNull();
  });
});

describe('the run page, the export and the policy editor', () => {
  it('shows where the time went, the slowest model, and warns about a model above 8 s per call', async () => {
    const { userId, token } = await user();
    const started = new Date(Date.now() - 600_000);
    const run = await prisma.run.create({
      data: {
        userId,
        goal: 'Sign in',
        status: 'succeeded',
        startedAt: started,
        finishedAt: new Date(started.getTime() + 400_000),
        activeMs: 300_000,
        modelMs: 200_000,
        modelCalls: 12,
        models: ['local:slow', 'openai:fast'],
        modelTime: { 'openai:fast': { calls: 10, ms: 30_000 }, 'local:slow': { calls: 2, ms: 170_000 } },
        steps: {
          create: [
            { seq: 1, kind: 'action', action: 'click', ok: true, summary: 'done', durationMs: 40_000 },
            { seq: 2, kind: 'note', action: 'busy_wait', ok: true, summary: 'Waited 12 s for the page to finish loading.', durationMs: 0, createdAt: new Date(started.getTime() + 100_000) },
            { seq: 3, kind: 'action', action: 'wait_for', ok: true, summary: 'done', durationMs: 8_000, createdAt: new Date(started.getTime() + 200_000) },
          ],
        },
      },
    });
    const auth = { authorization: `Bearer ${token}` };
    const page = await app.inject({ method: 'GET', url: `/api/runs/${run.id}`, headers: auth });
    expect(page.statusCode).toBe(200);
    const timing = page.json<{ data: { timing: Record<string, unknown> } }>().data.timing;
    expect(timing).toEqual({
      totalMs: 400_000,
      parts: { modelMs: 200_000, toolsMs: 40_000, siteMs: 20_000, ownerMs: 100_000, otherMs: 40_000 },
      models: [
        { model: 'local:slow', tiers: [], calls: 2, avgMs: 85_000 },
        { model: 'openai:fast', tiers: [], calls: 10, avgMs: 3_000 },
      ],
      slowest: { model: 'local:slow', tiers: [], calls: 2, avgMs: 85_000, slow: true },
    });
    expect(page.json<{ data: Record<string, unknown> }>().data).not.toHaveProperty('modelTime');

    const file = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/export?format=json&screenshots=none`, headers: auth });
    expect(file.statusCode).toBe(200);
    expect(JSON.parse(file.body).timing).toEqual(timing);

    const speed = await app.inject({ method: 'GET', url: '/api/agent-policies/model-speed', headers: auth });
    expect(speed.statusCode).toBe(200);
    expect(speed.json<{ data: unknown }>().data).toEqual({
      thresholdMs: 8_000,
      days: 30,
      models: [
        { model: 'local:slow', calls: 2, runs: 1, avgMs: 85_000, slow: true, finished: 1, succeeded: 1, successRate: 1 },
        { model: 'openai:fast', calls: 10, runs: 1, avgMs: 3_000, slow: false, finished: 1, succeeded: 1, successRate: 1 },
      ],
      // E59.6: no model tiers are set up in this database, so no capable model is named.
      capable: null,
    });
  });
});
